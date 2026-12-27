package com.knoxsolar.app;

import android.Manifest;
import android.annotation.SuppressLint;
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
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.RouteInfo;
import android.net.wifi.WifiNetworkSpecifier;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Reaches the inverter's Wi-Fi plug from close by, to put it on the house's Wi-Fi: over Bluetooth, or over the plug's own
 * hotspot. This side only carries questions and answers; what to ask is in public/plug.js. Nothing said here is logged,
 * because the Wi-Fi password is among it.
 */
@CapacitorPlugin(name = "Plug", permissions = {
    @Permission(alias = "nearby", strings = { Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT }),
    @Permission(alias = "location", strings = { Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION })
})
@SuppressLint("MissingPermission")
public class PlugPlugin extends Plugin {
    static final Pattern PN = Pattern.compile("[A-Z]\\d{17}|[A-Z]\\d{13}");
    private static final UUID CCC = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");
    /** The three layouts these plugs are known to use: service, write, notify. */
    private static final UUID[][] LAYOUTS = {
        { sig("1827"), sig("2adb"), sig("2adc") },
        { sig("1828"), sig("2add"), sig("2ade") },
        { own("0000"), own("0001"), own("0005") },
    };
    private static UUID sig(String s) { return UUID.fromString("0000" + s + "-0000-1000-8000-00805f9b34fb"); }
    private static UUID own(String s) { return UUID.fromString("5330" + s + "-0023-4bd4-bbd5-a6920e4c5653"); }

    private final ExecutorService work = Executors.newSingleThreadExecutor();
    private final Handler ui = new Handler(Looper.getMainLooper());

    // ---- Permission -------------------------------------------------------------------------------------------------

    private String needed() { return Build.VERSION.SDK_INT >= 31 ? "nearby" : "location"; }

    @PluginMethod
    public void scan(PluginCall call) {
        if (getPermissionState(needed()) != PermissionState.GRANTED) { requestPermissionForAlias(needed(), call, "allowed"); return; }
        look(call);
    }

    @PermissionCallback
    private void allowed(PluginCall call) {
        if (getPermissionState(needed()) == PermissionState.GRANTED) look(call); else call.reject("denied", "denied");
    }

    // ---- Finding plugs over Bluetooth ---------------------------------------------------------------------------------

    /** The plug's number, from whichever part of its announcement carries it. */
    static String number(String name, byte[] record) {
        for (String s : new String[] { name, record == null ? null : new String(record, StandardCharsets.ISO_8859_1) }) {
            if (s == null) continue;
            Matcher m = PN.matcher(s.toUpperCase(java.util.Locale.ROOT));
            if (m.find()) return m.group();
        }
        return null;
    }

    private BluetoothAdapter radio() {
        BluetoothManager m = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        return m == null ? null : m.getAdapter();
    }

    private void look(PluginCall call) {
        BluetoothAdapter a = radio();
        if (a == null) { call.reject("no-bluetooth", "no-bluetooth"); return; }
        BluetoothLeScanner s = a.isEnabled() ? a.getBluetoothLeScanner() : null;
        if (s == null) { call.reject("bluetooth-off", "bluetooth-off"); return; }
        Map<String, JSObject> seen = new LinkedHashMap<>();
        boolean[] over = { false };
        ScanCallback cb = new ScanCallback() {
            @Override public void onScanResult(int type, ScanResult r) {
                ScanRecord rec = r.getScanRecord();
                String pn = number(rec == null ? null : rec.getDeviceName(), rec == null ? null : rec.getBytes());
                if (pn == null) return;
                JSObject o = new JSObject();
                o.put("id", r.getDevice().getAddress()); o.put("pn", pn); o.put("rssi", r.getRssi());
                seen.put(pn, o);
            }
            @Override public void onScanFailed(int code) {
                if (!over[0]) { over[0] = true; call.reject("scan-failed", "scan-failed"); }
            }
        };
        s.startScan(null, new ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build(), cb);
        ui.postDelayed(() -> {
            try { s.stopScan(cb); } catch (RuntimeException off) { /* Bluetooth was turned off meanwhile */ }
            if (over[0]) return;
            over[0] = true;
            JSArray list = new JSArray();
            for (JSObject o : seen.values()) list.put(o);
            JSObject out = new JSObject();
            out.put("plugs", list);
            call.resolve(out);
        }, Math.min(15000, call.getInt("ms", 6000)));
    }

    // ---- One Bluetooth conversation -----------------------------------------------------------------------------------

    private volatile BluetoothGatt gatt;
    private BluetoothGattCharacteristic say, hear;
    private volatile boolean linked;
    private volatile CountDownLatch step = new CountDownLatch(1);
    private volatile boolean fine;
    private volatile byte[] value;
    private final ByteArrayOutputStream heard = new ByteArrayOutputStream();
    private volatile long heardAt;
    private int room = 20;

    private final BluetoothGattCallback events = new BluetoothGattCallback() {
        private void done(BluetoothGatt g, int status) { if (g == gatt) { fine = status == BluetoothGatt.GATT_SUCCESS; step.countDown(); } }
        @Override public void onConnectionStateChange(BluetoothGatt g, int status, int state) {
            if (g != gatt) return;
            linked = state == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS;
            fine = linked; step.countDown();
        }
        @Override public void onMtuChanged(BluetoothGatt g, int mtu, int status) { if (status == BluetoothGatt.GATT_SUCCESS) room = Math.max(20, mtu - 3); done(g, status); }
        @Override public void onServicesDiscovered(BluetoothGatt g, int status) { done(g, status); }
        @Override public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor d, int status) { done(g, status); }
        @Override public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic c, int status) { done(g, status); }
        @Override public void onCharacteristicRead(BluetoothGatt g, BluetoothGattCharacteristic c, int status) { value = c.getValue(); done(g, status); }
        @Override public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c) {
            byte[] v = c.getValue();
            if (v == null) return;
            synchronized (heard) { heard.write(v, 0, v.length); heardAt = System.nanoTime(); }
        }
    };

    private interface Ask { boolean go(); }
    /** Bluetooth takes one request at a time: start it, wait for its answer. */
    private boolean await(Ask a, int ms) throws InterruptedException {
        step = new CountDownLatch(1); fine = false;
        return a.go() && step.await(ms, TimeUnit.MILLISECONDS) && fine;
    }

    @PluginMethod
    public void open(PluginCall call) {
        String id = call.getString("id", "");
        BluetoothAdapter a = radio();
        if (a == null || !BluetoothAdapter.checkBluetoothAddress(id)) { call.reject("lost", "lost"); return; }
        work.execute(() -> {
            try {
                hangUp();
                BluetoothDevice d = a.getRemoteDevice(id);
                for (int k = 0; k < 3 && !linked; k++) { // the first try often fails on Android
                    if (gatt != null) { gatt.close(); gatt = null; }
                    step = new CountDownLatch(1);
                    gatt = d.connectGatt(getContext(), false, events, BluetoothDevice.TRANSPORT_LE);
                    if (gatt != null) step.await(9, TimeUnit.SECONDS);
                }
                if (!linked) throw new IOException("lost");
                room = 20;
                await(() -> gatt.requestMtu(247), 4000);
                if (!await(() -> gatt.discoverServices(), 10000)) throw new IOException("lost");
                say = hear = null;
                for (UUID[] l : LAYOUTS) {
                    BluetoothGattService s = gatt.getService(l[0]);
                    if (s == null || s.getCharacteristic(l[1]) == null || s.getCharacteristic(l[2]) == null) continue;
                    say = s.getCharacteristic(l[1]); hear = s.getCharacteristic(l[2]);
                    break;
                }
                if (say == null) throw new IOException("unknown-plug");
                gatt.setCharacteristicNotification(hear, true);
                BluetoothGattDescriptor ccc = hear.getDescriptor(CCC);
                if (ccc != null) { ccc.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE); await(() -> gatt.writeDescriptor(ccc), 5000); }
                call.resolve();
            } catch (IOException | InterruptedException | RuntimeException e) { hangUp(); fail(call, e); }
        });
    }

    /** Sends one line and returns what the plug says that contains `expect`; an empty text when it stays silent. */
    @PluginMethod
    public void ask(PluginCall call) {
        String text = call.getString("text", ""), expect = call.getString("expect", "");
        int ms = Math.min(20000, call.getInt("ms", 4000));
        boolean fresh = call.getBoolean("fresh", false);
        work.execute(() -> {
            try {
                if (!linked || say == null) throw new IOException("lost");
                synchronized (heard) { heard.reset(); }
                byte[] all = (text + (call.getBoolean("newline", false) ? "\r\n" : "")).getBytes(StandardCharsets.UTF_8);
                for (int at = 0; at < all.length; at += room) {
                    byte[] part = java.util.Arrays.copyOfRange(all, at, Math.min(all.length, at + room));
                    if (!await(() -> { say.setWriteType(BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT); say.setValue(part); return gatt.writeCharacteristic(say); }, 5000)) throw new IOException("lost");
                }
                long end = System.nanoTime() + ms * 1_000_000L, look = System.nanoTime() + 600_000_000L;
                String got = "";
                while (System.nanoTime() < end && linked) {
                    Thread.sleep(60);
                    String s; long quiet;
                    synchronized (heard) { s = new String(heard.toByteArray(), StandardCharsets.UTF_8); quiet = System.nanoTime() - heardAt; }
                    s = answer(s, text);
                    if (s.contains(expect)) { got = s; if (quiet > 500_000_000L) break; continue; }
                    // Some plugs never announce an answer; it has to be read. Not used for "are you connected now", where an old answer would mislead.
                    if (!fresh && System.nanoTime() > look && (hear.getProperties() & BluetoothGattCharacteristic.PROPERTY_READ) != 0) {
                        if (await(() -> gatt.readCharacteristic(hear), 2000) && value != null) {
                            String r = answer(new String(value, StandardCharsets.UTF_8), text);
                            if (r.contains(expect)) { got = r; break; }
                        }
                        look = System.nanoTime() + 600_000_000L;
                    }
                }
                if (got.isEmpty() && !linked) throw new IOException("lost");
                JSObject out = new JSObject();
                out.put("text", got);
                call.resolve(out);
            } catch (IOException | InterruptedException | RuntimeException e) { fail(call, e); }
        });
    }

    /** What was heard, without the plug repeating the question. "AT+LINK?:W000" is an answer; "AT+LINK?" is an echo. */
    static String answer(String heard, String asked) { return heard.replaceAll(Pattern.quote(asked) + "(?!:)", ""); }

    private void hangUp() {
        BluetoothGatt g = gatt;
        gatt = null; linked = false; say = hear = null;
        if (g != null) { try { g.disconnect(); g.close(); } catch (RuntimeException gone) { /* already closed */ } }
    }

    // ---- The plug's own hotspot ---------------------------------------------------------------------------------------

    private ConnectivityManager.NetworkCallback joined;
    private PlugWire wire;

    /** Joins the plug's hotspot (Android shows its own question for that) and has the plug call back. */
    @PluginMethod
    public void openHotspot(PluginCall call) {
        if (Build.VERSION.SDK_INT < 29) { call.reject("old-android", "old-android"); return; }
        String ssid = call.getString("pn", ""), pass = call.getString("password", "");
        if (ssid.isEmpty() || pass.length() < 8) { call.reject("bad-password", "bad-password"); return; }
        ConnectivityManager cm = (ConnectivityManager) getContext().getSystemService(Context.CONNECTIVITY_SERVICE);
        work.execute(() -> {
            leave();
            Network[] net = new Network[1];
            LinkProperties[] props = new LinkProperties[1];
            CountDownLatch ready = new CountDownLatch(1);
            NetworkRequest want = new NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .setNetworkSpecifier(new WifiNetworkSpecifier.Builder().setSsid(ssid).setWpa2Passphrase(pass).build()).build();
            joined = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network n) { net[0] = n; }
                @Override public void onLinkPropertiesChanged(Network n, LinkProperties p) {
                    net[0] = n; props[0] = p;
                    for (LinkAddress l : p.getLinkAddresses()) if (l.getAddress() instanceof Inet4Address) ready.countDown();
                }
                @Override public void onUnavailable() { ready.countDown(); }
            };
            try {
                cm.requestNetwork(want, joined, 60000);
                if (!ready.await(65, TimeUnit.SECONDS) || net[0] == null || props[0] == null) throw new IOException("no-hotspot");
                InetAddress me = null, plug = null;
                for (LinkAddress l : props[0].getLinkAddresses()) if (l.getAddress() instanceof Inet4Address) me = l.getAddress();
                for (RouteInfo r : props[0].getRoutes()) if (r.getGateway() instanceof Inet4Address && !r.getGateway().isAnyLocalAddress()) plug = r.getGateway();
                if (me == null) throw new IOException("no-hotspot");
                if (plug == null) { byte[] b = me.getAddress(); b[3] = 1; plug = InetAddress.getByAddress(b); } // these hotspots sit at .1
                try (DatagramSocket udp = new DatagramSocket(null); ServerSocket door = new ServerSocket()) {
                    net[0].bindSocket(udp);
                    udp.bind(new InetSocketAddress(me, 0));
                    door.setReuseAddress(true);
                    door.bind(new InetSocketAddress(me, PlugWire.TCP_PORT));
                    wire = PlugWire.call(udp, door, plug, PlugWire.UDP_PORT, me.getHostAddress(), 5, 3000);
                }
                call.resolve();
            } catch (IOException | InterruptedException | RuntimeException e) { leave(); fail(call, e); }
        });
    }

    @PluginMethod
    public void read(PluginCall call) {
        work.execute(() -> {
            try {
                if (wire == null) throw new IOException("lost");
                JSObject out = new JSObject();
                out.put("text", wire.read(call.getInt("setting", 0), call.getInt("ms", 6000)));
                call.resolve(out);
            } catch (IOException | RuntimeException e) { fail(call, e); }
        });
    }

    @PluginMethod
    public void write(PluginCall call) {
        work.execute(() -> {
            try {
                if (wire == null) throw new IOException("lost");
                wire.write(call.getInt("setting", 0), call.getString("value", ""), call.getInt("ms", 6000));
                call.resolve();
            } catch (IOException | RuntimeException e) { fail(call, e); }
        });
    }

    private void leave() {
        if (wire != null) { try { wire.close(); } catch (IOException gone) { /* closed */ } wire = null; }
        if (joined != null) {
            try { ((ConnectivityManager) getContext().getSystemService(Context.CONNECTIVITY_SERVICE)).unregisterNetworkCallback(joined); } catch (RuntimeException gone) { /* never registered */ }
            joined = null;
        }
    }

    // ---- The label ----------------------------------------------------------------------------------------------------

    /** Google's own scanner reads the QR code on the plug; the app itself never sees the camera. */
    @PluginMethod
    public void scanLabel(PluginCall call) {
        GmsBarcodeScanning.getClient(getActivity()).startScan()
            .addOnSuccessListener(b -> { JSObject o = new JSObject(); o.put("text", b.getRawValue() == null ? "" : b.getRawValue()); call.resolve(o); })
            .addOnCanceledListener(() -> call.reject("cancelled", "cancelled"))
            .addOnFailureListener(e -> call.reject("no-scanner", "no-scanner"));
    }

    @PluginMethod
    public void close(PluginCall call) { work.execute(() -> { hangUp(); leave(); call.resolve(); }); }

    @Override protected void handleOnDestroy() { hangUp(); leave(); work.shutdownNow(); super.handleOnDestroy(); }

    /** Only a short code leaves here, never the text that was sent. */
    private static void fail(PluginCall call, Exception e) {
        String m = e instanceof IOException && e.getMessage() != null && e.getMessage().matches("[a-z-]{4,20}") ? e.getMessage() : "lost";
        call.reject(m, m);
    }
}
