package fun.untamed.web;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanRecord;
import android.bluetooth.le.ScanResult;
import android.content.Context;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelUuid;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.ArrayAdapter;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

/**
 * Native Bluetooth LE for the web UI. Android's WebView has no Web Bluetooth,
 * so web/bridge.js exposes a navigator.bluetooth look-alike that calls these
 * methods. Results go back through window.__bleResult / window.__bleEvent.
 * Only the Nordic UART service is used.
 */
@SuppressLint("MissingPermission") // MainActivity requests permissions before any call reaches here
public class BleBridge {
    static final UUID NUS = UUID.fromString("6e400001-b5a3-f393-e0a9-e50e24dcca9e");
    static final UUID NUS_RX = UUID.fromString("6e400002-b5a3-f393-e0a9-e50e24dcca9e");
    static final UUID NUS_TX = UUID.fromString("6e400003-b5a3-f393-e0a9-e50e24dcca9e");
    static final UUID CCCD = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");

    interface PermissionAsker { void ensure(Runnable onGranted, Runnable onDenied); }

    private final Activity activity;
    private final WebView web;
    private final PermissionAsker permissions;
    private final Handler main = new Handler(Looper.getMainLooper());

    private BluetoothDevice device;
    private BluetoothGatt gatt;
    private BluetoothGattCharacteristic rx, tx;
    private int connectCb = -1, notifyCb = -1, writeCb = -1;

    BleBridge(Activity activity, WebView web, PermissionAsker permissions) {
        this.activity = activity;
        this.web = web;
        this.permissions = permissions;
    }

    // ---------- JS -> native ----------

    @JavascriptInterface
    public void requestDevice(int cb, boolean showAll) {
        main.post(() -> permissions.ensure(() -> scan(cb, showAll),
                () -> fail(cb, "NotAllowedError", "Bluetooth permission was denied")));
    }

    @JavascriptInterface
    public void connect(int cb) {
        main.post(() -> {
            if (device == null) { fail(cb, "NetworkError", "No device selected"); return; }
            closeGatt();
            connectCb = cb;
            gatt = Build.VERSION.SDK_INT >= 23
                    ? device.connectGatt(activity, false, gattCallback, BluetoothDevice.TRANSPORT_LE)
                    : device.connectGatt(activity, false, gattCallback);
        });
    }

    @JavascriptInterface
    public void disconnect() {
        main.post(() -> { if (gatt != null) gatt.disconnect(); });
    }

    @JavascriptInterface
    public void startNotifications(int cb) {
        main.post(() -> {
            if (gatt == null || tx == null) { fail(cb, "NetworkError", "Not connected"); return; }
            gatt.setCharacteristicNotification(tx, true);
            BluetoothGattDescriptor d = tx.getDescriptor(CCCD);
            if (d == null) { ok(cb, "null"); return; }
            notifyCb = cb;
            byte[] v = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE;
            boolean started;
            if (Build.VERSION.SDK_INT >= 33) started = gatt.writeDescriptor(d, v) == BluetoothGatt.GATT_SUCCESS;
            else { d.setValue(v); started = gatt.writeDescriptor(d); }
            if (!started) { notifyCb = -1; fail(cb, "NetworkError", "Could not enable notifications"); }
        });
    }

    @JavascriptInterface
    public void write(int cb, String hex, boolean withResponse) {
        main.post(() -> {
            if (gatt == null || rx == null) { fail(cb, "NetworkError", "Not connected"); return; }
            byte[] data = fromHex(hex);
            int type = withResponse ? BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                    : BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE;
            writeCb = cb;
            boolean started;
            if (Build.VERSION.SDK_INT >= 33) started = gatt.writeCharacteristic(rx, data, type) == BluetoothGatt.GATT_SUCCESS;
            else { rx.setWriteType(type); rx.setValue(data); started = gatt.writeCharacteristic(rx); }
            if (!started) { writeCb = -1; fail(cb, "NetworkError", "Bluetooth write failed (busy?)"); }
        });
    }

    // ---------- scanning + device picker ----------

    private void scan(int cb, boolean showAll) {
        BluetoothManager bm = (BluetoothManager) activity.getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = bm == null ? null : bm.getAdapter();
        if (adapter == null || !adapter.isEnabled()) {
            fail(cb, "NotFoundError", "Bluetooth is off. Turn it on and try again.");
            return;
        }
        BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
        List<BluetoothDevice> found = new ArrayList<>();
        ArrayAdapter<String> labels = new ArrayAdapter<>(activity, android.R.layout.select_dialog_item);
        final boolean[] done = {false};

        ScanCallback scanCb = new ScanCallback() {
            @Override public void onScanResult(int type, ScanResult r) {
                BluetoothDevice d = r.getDevice();
                String name = d.getName();
                ScanRecord rec = r.getScanRecord();
                if (name == null && rec != null) name = rec.getDeviceName();
                boolean hasNus = rec != null && rec.getServiceUuids() != null && rec.getServiceUuids().contains(new ParcelUuid(NUS));
                boolean cowboy = name != null && name.toUpperCase(Locale.ROOT).startsWith("COWBOY");
                if (!showAll && !cowboy && !hasNus) return;
                for (BluetoothDevice f : found) if (f.getAddress().equals(d.getAddress())) return;
                found.add(d);
                labels.add((name != null ? name : "Unknown device") + "\n" + d.getAddress() + "  ·  " + r.getRssi() + " dBm");
            }
        };

        AlertDialog dialog = new AlertDialog.Builder(activity)
                .setTitle("Scanning for your Cowboy…")
                .setAdapter(labels, (dlg, which) -> {
                    done[0] = true;
                    device = found.get(which);
                    String name = device.getName();
                    try {
                        JSONObject o = new JSONObject();
                        o.put("name", name != null ? name : "Bike");
                        o.put("id", device.getAddress());
                        ok(cb, o.toString());
                    } catch (Exception e) { fail(cb, "NetworkError", e.toString()); }
                })
                .setNegativeButton("Cancel", null)
                .create();
        dialog.setOnDismissListener(dlg -> {
            try { scanner.stopScan(scanCb); } catch (Exception ignored) {}
            if (!done[0]) fail(cb, "NotFoundError", "No device selected");
        });
        dialog.show();
        scanner.startScan(scanCb);
    }

    // ---------- GATT ----------

    private final BluetoothGattCallback gattCallback = new BluetoothGattCallback() {
        @Override public void onConnectionStateChange(BluetoothGatt g, int status, int state) {
            main.post(() -> {
                if (g != gatt) return;
                if (state == BluetoothProfile.STATE_CONNECTED) {
                    if (!g.discoverServices()) finishConnect(false, "Service discovery failed");
                } else if (state == BluetoothProfile.STATE_DISCONNECTED) {
                    if (connectCb != -1) finishConnect(false, "Connection failed (status " + status + "). Is the Cowboy app fully closed?");
                    failPending("Bike disconnected");
                    closeGatt();
                    event("disconnected", "null");
                }
            });
        }

        @Override public void onServicesDiscovered(BluetoothGatt g, int status) {
            main.post(() -> {
                BluetoothGattService s = g.getService(NUS);
                if (s == null) { finishConnect(false, "This device has no Nordic UART service. Is it your Cowboy?"); g.disconnect(); return; }
                rx = s.getCharacteristic(NUS_RX);
                tx = s.getCharacteristic(NUS_TX);
                if (rx == null || tx == null) { finishConnect(false, "UART characteristics missing"); g.disconnect(); return; }
                finishConnect(true, null);
            });
        }

        @Override public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor d, int status) {
            main.post(() -> {
                int cb = notifyCb; notifyCb = -1;
                if (cb == -1) return;
                if (status == BluetoothGatt.GATT_SUCCESS) ok(cb, "null");
                else fail(cb, "NetworkError", "Enabling notifications failed (status " + status + ")");
            });
        }

        @Override public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic c, int status) {
            main.post(() -> {
                int cb = writeCb; writeCb = -1;
                if (cb == -1) return;
                if (status == BluetoothGatt.GATT_SUCCESS) ok(cb, "null");
                else fail(cb, "NetworkError", "Write failed (status " + status + ")");
            });
        }

        @Override public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c, byte[] value) {
            if (NUS_TX.equals(c.getUuid())) event("notify", JSONObject.quote(toHex(value)));
        }

        @SuppressWarnings("deprecation")
        @Override public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c) {
            if (Build.VERSION.SDK_INT < 33 && NUS_TX.equals(c.getUuid())) event("notify", JSONObject.quote(toHex(c.getValue())));
        }
    };

    private void finishConnect(boolean success, String error) {
        int cb = connectCb; connectCb = -1;
        if (cb == -1) return;
        if (success) ok(cb, "null"); else fail(cb, "NetworkError", error);
    }

    private void failPending(String msg) {
        if (notifyCb != -1) { fail(notifyCb, "NetworkError", msg); notifyCb = -1; }
        if (writeCb != -1) { fail(writeCb, "NetworkError", msg); writeCb = -1; }
    }

    void closeGatt() {
        if (gatt != null) { gatt.close(); gatt = null; }
        rx = tx = null;
    }

    // ---------- native -> JS ----------

    private void ok(int cb, String jsonValue) { js("window.__bleResult(" + cb + ",true," + jsonValue + ")"); }

    private void fail(int cb, String name, String msg) {
        js("window.__bleResult(" + cb + ",false," + JSONObject.quote(name) + "," + JSONObject.quote(msg) + ")");
    }

    private void event(String type, String jsonValue) {
        js("window.__bleEvent(" + JSONObject.quote(type) + "," + jsonValue + ")");
    }

    private void js(String code) { main.post(() -> web.evaluateJavascript(code, null)); }

    static String toHex(byte[] b) {
        StringBuilder sb = new StringBuilder(b.length * 2);
        for (byte x : b) sb.append(String.format(Locale.ROOT, "%02x", x));
        return sb.toString();
    }

    static byte[] fromHex(String s) {
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i < out.length; i++) out[i] = (byte) Integer.parseInt(s.substring(i * 2, i * 2 + 2), 16);
        return out;
    }
}
