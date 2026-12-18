package com.speechless666.t3.spike;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.JSObject;
import com.getcapacitor.annotation.CapacitorPlugin;
import android.util.Base64;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "T3PairedTransport")
public class PairedTransportPlugin extends Plugin {
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    /**
     * Reads never share the ordered lane. The media download runs one picture after
     * another through the same transport the page uses, and behind a 45-second
     * call timeout a single queued media fetch delayed every Entry open — the page
     * showed Home and then filled in field by field while the requests waited.
     * Reads are independent and go wide; mutations keep the single lane so their
     * order is unchanged.
     */
    private final ExecutorService readExecutor = Executors.newFixedThreadPool(4);
    private final ExecutorService snapshotExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService queryExecutor = Executors.newFixedThreadPool(2);

    @Override protected void handleOnDestroy() {
        snapshotExecutor.shutdown();
        queryExecutor.shutdown();
        super.handleOnDestroy();
    }
    /**
     * Pairing state must not queue behind an API request. The page asks for its
     * own library identity through `status` on every offline read, while the
     * transport's connect timeout can hold the request worker for as long as
     * eight seconds when the paired host is unreachable — measured on device:
     * the same Entry open took 313 ms with no probe in flight and 7674 ms while
     * a capabilities probe was stalled (the read ended with the request).
     */
    private final ExecutorService pairingExecutor = Executors.newSingleThreadExecutor();
    @PluginMethod public void pair(PluginCall call) {
        getActivity().runOnUiThread(() -> ((MainActivity)getActivity()).showPairingDialog());
        call.resolve();
    }
    @PluginMethod public void copyText(PluginCall call) {
        String document = getBridge().getAppUrl();
        String text = call.getString("text");
        if (document == null || !(document.startsWith("https://localhost/") || document.equals("https://localhost")) || text == null) { call.reject("Untrusted clipboard request"); return; }
        getActivity().runOnUiThread(() -> {
            try {
                android.content.ClipboardManager clipboard = (android.content.ClipboardManager)getContext().getSystemService(android.content.Context.CLIPBOARD_SERVICE);
                clipboard.setPrimaryClip(android.content.ClipData.newPlainText("T3", text));
                call.resolve();
            } catch (Exception e) { call.reject("Clipboard unavailable"); }
        });
    }
    @PluginMethod public void status(PluginCall call) {
        // The bundled page's very first call: proof the document rendered at all.
        if (getActivity() instanceof MainActivity) ((MainActivity)getActivity()).markPageBooted();
        pairingExecutor.execute(() -> { try { PairingState state = new PairingVault(getContext()).load(); JSObject result = new JSObject(); result.put("paired",state != null); if (state != null) result.put("libraryId",state.libraryId); call.resolve(result); } catch (Exception e) { call.reject("Pairing storage invalid; pair again without clearing offline work"); } });
    }
    @PluginMethod public void updateVersion(PluginCall call) {
        if (getContext().getResources().getInteger(R.integer.t3_demo_pairing_port) != 0) {
            call.reject("T3 Demo is updated with the dedicated Demo APK");
            return;
        }
        try {
            android.content.pm.PackageInfo info = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            long code = android.os.Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
            JSObject result = new JSObject();
            result.put("version", info.versionName);
            result.put("versionCode", code);
            call.resolve(result);
        } catch (android.content.pm.PackageManager.NameNotFoundException e) { call.reject("T3 version unavailable"); }
    }
    @PluginMethod public void openUpdateApk(PluginCall call) {
        if (getContext().getResources().getInteger(R.integer.t3_demo_pairing_port) != 0) {
            call.reject("T3 Demo is updated with the dedicated Demo APK");
            return;
        }
        String document = getBridge().getAppUrl();
        String version = call.getString("version", "");
        if (document == null || !(document.startsWith("https://localhost/") || document.equals("https://localhost"))
            || !version.matches("[0-9]{1,9}\\.[0-9]{1,9}\\.[0-9]{1,9}")) {
            call.reject("Invalid update request");
            return;
        }
        String url = "https://github.com/Sp1cHless/TagTraceTrove/releases/download/v" + version + "/T3-" + version + ".apk";
        getActivity().runOnUiThread(() -> {
            try {
                getActivity().startActivity(new android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url)));
                call.resolve();
            } catch (android.content.ActivityNotFoundException e) { call.reject("No browser can open the APK download"); }
        });
    }
    @PluginMethod public void diagnostics(PluginCall call) {
        String document = getBridge().getAppUrl();
        if (document == null || !(document.startsWith("https://localhost/") || document.equals("https://localhost"))) { call.reject("Untrusted document"); return; }
        pairingExecutor.execute(() -> {
            try {
                JSObject result = new JSObject(PairingDiagnostics.snapshot().toString());
                try { result.put("paired", new PairingVault(getContext()).load() != null); result.put("storageReadable", true); }
                catch (Exception stored) { result.put("paired", false); result.put("storageReadable", false); result.put("storageErrorClass", stored.getClass().getSimpleName()); }
                call.resolve(result);
            } catch (Exception error) { call.reject("Pairing diagnostics unavailable"); }
        });
    }
    @PluginMethod public void request(PluginCall call) {
        // Plugins are callable only by the bundled local document; navigation outside it is external.
        // The bridge's app URL is a plain field readable from any thread; reading
        // WebView state here would be a fatal wrong-thread crash.
        String document = getBridge().getAppUrl();
        if (document == null || !(document.startsWith("https://localhost/") || document.equals("https://localhost"))) { call.reject("Untrusted document"); return; }
        String method = call.getString("method","GET");
        boolean read = "GET".equals(method) || "HEAD".equals(method);
        // Scheduling only. Keep the original verification and retry rules for every POST.
        String route = call.getString("path","").split("\\?", 2)[0];
        boolean query = "POST".equals(method) && "/api/entries/query".equals(route);
        boolean snapshot = ("GET".equals(method) && "/api/sync/snapshot".equals(route))
            || ("POST".equals(method) && ("/api/sync/blocks".equals(route)
                || "/api/sync/delta".equals(route) || "/api/sync/ack".equals(route)));
        ExecutorService lane = snapshot ? snapshotExecutor : query ? queryExecutor : read ? readExecutor : executor;
        final long queued = android.os.SystemClock.elapsedRealtime();
        lane.execute(() -> {
            long started = android.os.SystemClock.elapsedRealtime();
            try {
                PairingState state = new PairingVault(getContext()).load(); if (state == null) throw new SecurityException("Pairing required");
                // A read already carries the token and the server is the authority, so it is
                // not given a second round-trip of its own; a write confirms identity first.
                if (!read) state.verify();
                String body = call.getString("body");
                byte[] bytes = body == null ? null : Base64.decode(body,Base64.NO_WRAP);
                // Reads try every remembered LAN address; a write confirms authority first
                // (which also selects one address) and is never replayed on another.
                long sent = android.os.SystemClock.elapsedRealtime();
                PinnedLanTransport.Result response = read
                    ? state.request(call.getString("path",""),method,call.getString("contentType"),bytes)
                    : state.transport.request(call.getString("path",""),method,call.getString("contentType"),bytes,state.token);
                long received = android.os.SystemClock.elapsedRealtime();
                JSObject result = new JSObject(); result.put("status",response.status); result.put("url","https://localhost" + response.path); result.put("contentType",response.contentType); result.put("body",Base64.encodeToString(response.bytes,Base64.NO_WRAP)); call.resolve(result);
                android.util.Log.d("T3Timing", "lane=" + (snapshot ? "snapshot" : query ? "query" : read ? "read" : "write")
                    + " queue=" + (started-queued) + " prepare=" + (sent-started)
                    + " request=" + (received-sent) + " resolve=" + (android.os.SystemClock.elapsedRealtime()-received)
                    + " bytes=" + response.bytes.length);
            } catch (SecurityException | javax.net.ssl.SSLException e) { call.reject("Pairing authority rejected; offline work preserved", "PAIRING_REJECTED"); }
            catch (java.io.IOException e) { call.reject("Network unavailable; offline work preserved", "NETWORK_UNAVAILABLE"); }
            catch (Exception e) { call.reject("Pairing storage or request rejected; offline work preserved", "PAIRING_REJECTED"); }
        });
    }
}
