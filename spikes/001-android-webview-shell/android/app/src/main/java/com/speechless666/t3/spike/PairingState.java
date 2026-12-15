package com.speechless666.t3.spike;

import org.json.JSONArray;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;

/**
 * One library identity, one certificate pin, and every LAN address this device has
 * paired through. The certificate is the identity (its leaf is pinned on every new
 * connection), so the same authorization works on every remembered address; a new
 * Wi-Fi adds an address to this list instead of replacing the only one.
 */
public final class PairingState {
    private static final int MAX_ENDPOINTS = 16;
    /** Ordered candidates; the first is the address the last successful request used. */
    public final List<PinnedLanTransport> transports;
    /** Kept for every existing caller: the preferred candidate. */
    public volatile PinnedLanTransport transport;
    public final String libraryId, deviceId, token, pin;

    private PairingState(List<PinnedLanTransport> transports, String libraryId, String deviceId, String token, String pin) {
        this.transports = transports;
        this.transport = transports.get(0);
        this.libraryId = libraryId; this.deviceId = deviceId; this.token = token; this.pin = pin;
    }
    private static void shape(JSONObject object, String... keys) {
        HashSet<String> actual = new HashSet<>(); object.keys().forEachRemaining(actual::add);
        if (!actual.equals(new HashSet<>(Arrays.asList(keys)))) throw new IllegalArgumentException("Invalid pairing shape");
    }
    private static long integer(JSONObject object, String key) throws Exception {
        Object value = object.get(key); if (!(value instanceof Integer || value instanceof Long)) throw new IllegalArgumentException("Invalid numeric field"); return ((Number) value).longValue();
    }
    private static String text(JSONObject object, String key) throws Exception { Object value = object.get(key); if (!(value instanceof String) || ((String)value).isEmpty()) throw new IllegalArgumentException("Invalid text field"); return (String)value; }
    private static String token(JSONObject object) throws Exception {
        String token = text(object,"token"), device = text(object,"deviceId");
        if (!token.matches("[A-Za-z0-9_-]{43}") || !device.matches("[a-fA-F0-9-]{36}")) throw new IllegalArgumentException("Invalid credentials");
        return token;
    }
    /** Version 1 (one endpoint) is still read so an installed vault survives the upgrade. */
    public static PairingState parse(String json) throws Exception {
        JSONObject object = new JSONObject(json);
        int version = (int) integer(object, "version");
        String token = token(object), libraryId = text(object,"libraryId"), pin = text(object,"certificateSha256");
        List<String> endpoints = new ArrayList<>();
        if (version == 1) {
            shape(object, "version", "endpoint", "certificateSha256", "libraryId", "deviceId", "token");
            endpoints.add(text(object, "endpoint"));
        } else if (version == 2) {
            shape(object, "version", "endpoints", "certificateSha256", "libraryId", "deviceId", "token");
            JSONArray array = object.getJSONArray("endpoints");
            if (array.length() < 1 || array.length() > MAX_ENDPOINTS) throw new IllegalArgumentException("Invalid endpoint list");
            for (int index = 0; index < array.length(); index++) {
                Object value = array.get(index);
                if (!(value instanceof String) || ((String)value).isEmpty()) throw new IllegalArgumentException("Invalid endpoint list");
                if (!endpoints.contains(value)) endpoints.add((String)value);
            }
        } else throw new IllegalArgumentException("Unsupported version");
        List<PinnedLanTransport> transports = new ArrayList<>();
        for (String endpoint : endpoints) transports.add(new PinnedLanTransport(endpoint, pin));
        return new PairingState(transports, libraryId, text(object,"deviceId"), token, pin);
    }
    public JSONObject serialize() throws Exception {
        JSONArray endpoints = new JSONArray();
        for (PinnedLanTransport candidate : snapshot()) endpoints.put(candidate.endpoint);
        return new JSONObject().put("version",2).put("endpoints",endpoints).put("certificateSha256",pin).put("libraryId",libraryId).put("deviceId",deviceId).put("token",token);
    }
    private synchronized List<PinnedLanTransport> snapshot() { return new ArrayList<>(transports); }
    /** The address that just answered becomes the first candidate for the next request. */
    private synchronized void prefer(PinnedLanTransport chosen) {
        if (transports.size() > 1 && transports.get(0) != chosen) { transports.remove(chosen); transports.add(0, chosen); }
        transport = chosen;
    }
    /**
     * Reads try every remembered address. Fall-through happens only when the connection
     * itself failed; a TLS pin failure or any HTTP response is a real answer and stops.
     * Writes do not use this: they confirm authority first and then send to one address,
     * so a mutation that may already have landed is never replayed elsewhere.
     */
    public PinnedLanTransport.Result request(String path, String method, String contentType, byte[] body, PairingDiagnostics.Trace trace, String phase) throws Exception {
        Exception unavailable = null;
        for (PinnedLanTransport candidate : snapshot()) {
            try {
                if (trace != null) trace.endpoint(candidate.endpoint);
                PinnedLanTransport.Result result = candidate.request(path, method, contentType, body, token, trace, phase);
                prefer(candidate);
                return result;
            } catch (javax.net.ssl.SSLException | SecurityException terminal) {
                throw terminal;
            } catch (java.io.IOException connection) {
                unavailable = connection;
            }
        }
        throw unavailable == null ? new java.io.IOException("No paired address") : unavailable;
    }
    public PinnedLanTransport.Result request(String path, String method, String contentType, byte[] body) throws Exception {
        return request(path, method, contentType, body, null, null);
    }
    /**
     * Confirms authorization and exact library identity against the server on a fresh
     * connection, trying remembered addresses until one answers. It is deliberately not
     * called before every read: the request itself carries the token and the server is
     * the authority. Writes call it first, which also selects the address they use.
     */
    public void verify() throws Exception {
        verify(null);
    }
    private void verify(PairingDiagnostics.Trace trace) throws Exception {
        if (!token.matches("[A-Za-z0-9_-]{43}") || !deviceId.matches("[a-fA-F0-9-]{36}")) throw new SecurityException("Invalid authorization");
        Exception unavailable = null;
        for (PinnedLanTransport candidate : snapshot()) {
            try {
                if (trace != null) trace.endpoint(candidate.endpoint);
                PinnedLanTransport.Result result = candidate.requestFreshConnection("/api/sync/capabilities","GET",null,null,token,trace,"verify");
                if (result.status != 200) throw new PairingDiagnostics.Failure("VERIFY_HTTP_REJECTED");
                if (!libraryId.equals(new JSONObject(new String(result.bytes, StandardCharsets.UTF_8)).getString("libraryId"))) throw new PairingDiagnostics.Failure("LIBRARY_CHANGED");
                prefer(candidate);
                if (trace != null) trace.stage("verify_response");
                return;
            } catch (javax.net.ssl.SSLException | SecurityException terminal) {
                throw terminal;
            } catch (java.io.IOException connection) {
                unavailable = connection;
            }
        }
        throw unavailable == null ? new java.io.IOException("No paired address") : unavailable;
    }
    public static void validateReplacement(String payload, PairingState previous, boolean confirmed) throws Exception {
        if (previous == null) return;
        if (!previous.libraryId.equals(new JSONObject(payload).getString("libraryId"))) throw new SecurityException("Different library: keep current pairing. Export queued work before choosing a separate library; existing offline copy is not replaced.");
        if (!confirmed) throw new SecurityException("Explicit replacement confirmation required");
    }
    public static PairingState claim(String payload) throws Exception {
        return claim(payload, null, null);
    }
    static void requirePairingPort(String payload, int port) throws Exception {
        java.net.URI endpoint = new java.net.URI(new JSONObject(payload).getString("endpoint"));
        if (!"https".equals(endpoint.getScheme()) || endpoint.getPort() != port) {
            throw new PairingDiagnostics.Failure("DEMO_ENDPOINT_REQUIRED");
        }
    }
    public static PairingState claim(String payload, PairingDiagnostics.Trace trace) throws Exception {
        return claim(payload, null, trace);
    }
    /**
     * Claims a fresh QR and merges its address into the addresses already known for the
     * same library. The certificate normally does not change, so every old address stays
     * valid; a deliberately replaced certificate still applies to all of them.
     */
    public static PairingState claim(String payload, PairingState previous, PairingDiagnostics.Trace trace) throws Exception {
        if (trace != null) trace.stage("qr_parse");
        JSONObject object = new JSONObject(payload); shape(object,"version","endpoint","libraryId","protocolMin","protocolMax","code","expiresAt","certificateSha256");
        if (trace != null) trace.stage("qr_protocol");
        if (integer(object,"version") != 1 || integer(object,"protocolMin") > 1 || integer(object,"protocolMax") < 1) throw new PairingDiagnostics.Failure("QR_INCOMPATIBLE");
        if (trace != null) { trace.stage("qr_expiry"); trace.timing(integer(object,"expiresAt")); }
        if (integer(object,"expiresAt") <= System.currentTimeMillis()) throw new PairingDiagnostics.Failure("QR_EXPIRED");
        if (trace != null) trace.stage("qr_endpoint");
        String code = text(object,"code"); if (!code.matches("[A-Za-z0-9_-]{43}")) throw new PairingDiagnostics.Failure("INVALID_QR");
        String pin = text(object,"certificateSha256");
        PinnedLanTransport transport = new PinnedLanTransport(text(object,"endpoint"),pin);
        if (trace != null) trace.endpoint(transport.endpoint);
        String libraryId = text(object,"libraryId");
        JSONObject body = new JSONObject().put("code",code).put("libraryId",libraryId).put("protocolVersion",1).put("deviceName","Android T3");
        if (trace != null) trace.stage("claim_request");
        PinnedLanTransport.Result result = transport.request("/api/pairing/claim","POST","application/json",body.toString().getBytes(StandardCharsets.UTF_8),null,trace,"claim");
        if (result.status != 201) {
            String reason = "CLAIM_HTTP_REJECTED";
            try {
                String reported = new JSONObject(new String(result.bytes,StandardCharsets.UTF_8)).getJSONObject("error").optString("pairingReason");
                if (Arrays.asList("CLAIM_CODE_UNAVAILABLE", "CLAIM_LIBRARY_MISMATCH", "CLAIM_INVALID_REQUEST").contains(reported)) reason = reported;
            } catch (Exception ignored) { }
            throw new PairingDiagnostics.Failure(reason);
        }
        if (trace != null) trace.stage("claim_response");
        JSONObject response = new JSONObject(new String(result.bytes,StandardCharsets.UTF_8)); shape(response,"version","libraryId","deviceId","token");
        if (integer(response,"version") != 1 || !libraryId.equals(text(response,"libraryId"))) throw new PairingDiagnostics.Failure("LIBRARY_CHANGED");
        List<String> endpoints = new ArrayList<>();
        endpoints.add(transport.endpoint);
        if (previous != null && previous.libraryId.equals(libraryId)) {
            for (PinnedLanTransport known : previous.snapshot()) {
                if (endpoints.size() >= MAX_ENDPOINTS) break;
                if (!endpoints.contains(known.endpoint)) endpoints.add(known.endpoint);
            }
        }
        List<PinnedLanTransport> transports = new ArrayList<>();
        for (String endpoint : endpoints) transports.add(new PinnedLanTransport(endpoint, pin));
        PairingState state = new PairingState(transports, libraryId, text(response,"deviceId"), text(response,"token"), pin);
        if (trace != null) trace.passed("claim_response");
        state.verify(trace); return state;
    }
}
