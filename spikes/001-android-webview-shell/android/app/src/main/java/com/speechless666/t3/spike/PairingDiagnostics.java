package com.speechless666.t3.spike;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.UUID;
import java.util.function.Consumer;

/** Bounded, app-private journal. Only typed fields enter it, never payloads or exception messages. */
public final class PairingDiagnostics {
    private static JSONArray attempts = new JSONArray();
    private static Consumer<String> persist = value -> {};
    private static boolean persistenceFailed;
    private static JSONObject environment = new JSONObject();
    public static synchronized void environment(String version, int androidApi, String model) {
        put(environment, "appVersion", version); put(environment, "androidApi", androidApi); put(environment, "model", model); save();
    }
    public static synchronized void initialize(String saved, Consumer<String> sink) {
        persist = sink;
        persistenceFailed = false;
        try { attempts = new JSONObject(saved == null ? "{}" : saved).optJSONArray("attempts"); }
        catch (Exception ignored) { attempts = null; }
        if (attempts == null) attempts = new JSONArray();
        while (attempts.length() > 8) attempts.remove(0);
        // A process may have died while connecting or saving. Preserve that fact on cold start.
        for (int i = 0; i < attempts.length(); i++) {
            JSONObject row = attempts.optJSONObject(i);
            if (row != null && "running".equals(row.optString("status"))) put(row, "status", "interrupted");
        }
        save();
    }
    private static void put(JSONObject object, String key, Object value) {
        try { object.put(key, value); } catch (Exception ignored) { }
    }
    private static void save() {
        try { persist.accept(snapshot().toString()); } catch (Exception ignored) { persistenceFailed = true; }
    }
    public static synchronized JSONObject snapshot() {
        JSONObject result = new JSONObject();
        put(result, "version", 1); put(result, "persistenceFailed", persistenceFailed);
        put(result, "device", environment);
        // Return a copy so a bridge caller cannot mutate the journal.
        try { put(result, "attempts", new JSONArray(attempts.toString())); } catch (Exception ignored) { }
        return result;
    }
    public static synchronized Trace start(String source) {
        JSONObject row = new JSONObject();
        put(row, "attemptId", UUID.randomUUID().toString()); put(row, "startedAt", System.currentTimeMillis());
        put(row, "source", "camera".equals(source) ? "camera" : "paste");
        put(row, "status", "running"); put(row, "events", new JSONArray());
        attempts.put(row); while (attempts.length() > 8) attempts.remove(0);
        Trace trace = new Trace(row); trace.stage("payload_received"); return trace;
    }
    public static final class Failure extends SecurityException {
        public final String code;
        public Failure(String code) { super(code); this.code = code; }
    }
    public static String classify(Throwable error, String stage) {
        java.util.List<Throwable> causes = new java.util.ArrayList<>();
        for (Throwable e = error; e != null && causes.size() < 8 && !causes.contains(e); e = e.getCause()) causes.add(e);
        // SSLException extends IOException: inspect the whole cause chain before generic I/O.
        for (Throwable e : causes) {
            if (e instanceof Failure) return ((Failure)e).code;
            if (e instanceof java.security.cert.CertificateExpiredException) return "TLS_CERTIFICATE_EXPIRED";
            if (e instanceof java.security.cert.CertificateNotYetValidException) return "TLS_CERTIFICATE_NOT_YET_VALID";
        }
        for (Throwable e : causes) {
            if (e instanceof javax.net.ssl.SSLException || e instanceof java.security.cert.CertificateException) return "TLS_VALIDATION_FAILED";
        }
        if (stage.equals("scan")) return "SCANNER_FAILED";
        if (stage.startsWith("vault_")) return "PAIRING_STORAGE_FAILED";
        for (Throwable e : causes) {
            if (e instanceof java.net.SocketTimeoutException) return "NETWORK_TIMEOUT";
            if (e instanceof java.net.ConnectException) return "CONNECTION_FAILED";
            if (e instanceof java.net.UnknownHostException) return "ADDRESS_UNRESOLVED";
            if (e instanceof java.io.IOException) return "NETWORK_IO_FAILED";
        }
        if (stage.startsWith("qr_") || stage.equals("replacement_check")) return "INVALID_QR";
        if (stage.endsWith("response")) return "INVALID_SERVER_RESPONSE";
        return "PAIRING_FAILED";
    }
    public static String explanation(String code) {
        switch (code) {
            case "SCANNER_FAILED": return "无法打开扫码界面。请检查相机权限，也可以粘贴配对内容。";
            case "QR_EXPIRED": return "二维码已过期。请核对手机和电脑的时间，再生成新二维码。";
            case "QR_INCOMPATIBLE": return "两端的配对协议不兼容。请更新手机和电脑上的 T3，再生成新二维码。";
            case "INVALID_QR": return "无法识别配对内容。请扫描电脑端 T3 设置中的二维码，或粘贴完整的配对内容。";
            case "DIFFERENT_LIBRARY": return "二维码属于另一个资料库，已保留当前配对。";
            case "DEMO_ENDPOINT_REQUIRED": return "请扫描电脑端 T3 Demo 的配对二维码。T3 Demo 使用 8786 端口。";
            case "TLS_CERTIFICATE_EXPIRED": return "电脑证书已过期。请核对两端时间，检查电脑端证书有效期。";
            case "TLS_CERTIFICATE_NOT_YET_VALID": return "电脑证书尚未生效。请核对手机和电脑的日期与时间后重试。";
            case "TLS_VALIDATION_FAILED": return "无法验证加密连接。请确认连接的是自己的电脑，在该电脑上重新生成二维码再试。";
            case "NETWORK_TIMEOUT": return "等待电脑响应超时。请确认两端在同一局域网，电脑未休眠，防火墙允许 T3 连接。";
            case "CONNECTION_FAILED": return "无法连接电脑。请打开电脑端 T3，确认已允许手机连接，再生成新二维码。";
            case "NETWORK_IO_FAILED": return "与电脑通信时出错。请检查无线网络是否稳定，再扫描新二维码。";
            case "ADDRESS_UNRESOLVED": return "手机无法解析电脑地址。请连接电脑所在的局域网，重新生成二维码。";
            case "PAIRING_STORAGE_FAILED": return "手机无法保存或读取加密授权。请检查剩余存储空间，重启手机后再试。请勿清除应用数据。";
            case "CLAIM_CODE_UNAVAILABLE": return "配对码已失效或已使用。请在电脑上生成新二维码并立即扫描。";
            case "CLAIM_LIBRARY_MISMATCH": case "LIBRARY_CHANGED": return "电脑返回的资料库与二维码不一致。请确认电脑打开了正确的资料库，重新生成二维码。";
            case "CLAIM_INVALID_REQUEST": return "电脑无法识别配对请求。请核对两端版本并扫描新二维码。";
            case "CLAIM_HTTP_REJECTED": return "电脑拒绝了配对请求。请确认电脑允许手机连接，再生成新二维码。";
            case "VERIFY_HTTP_REJECTED": return "已取得授权，但验证未通过。请检查电脑端的设备授权状态，再扫描新二维码。";
            case "INVALID_SERVER_RESPONSE": return "无法识别电脑返回的配对信息。请核对两端版本，仍失败时请复制诊断。";
            default: return "暂时无法完成配对。请复制诊断，反馈时附上诊断编号。";
        }
    }
    public static final class Trace {
        private final JSONObject row;
        private final long startedNanos = System.nanoTime();
        private String stage = "payload_received";
        private Trace(JSONObject row) { this.row = row; }
        public String id() { return row.optString("attemptId"); }
        public void stage(String value) { event(value, "started", null); }
        public void passed(String value) { event(value, "passed", null); }
        public void warning(String value, Throwable error) { event(value, "warning", error.getClass().getSimpleName()); }
        public void timing(long expiresAt) {
            synchronized (PairingDiagnostics.class) {
                put(row, "phoneTime", System.currentTimeMillis()); put(row, "qrExpiresAt", expiresAt);
                put(row, "qrRemainingMs", expiresAt - System.currentTimeMillis()); save();
            }
        }
        public void endpoint(String endpoint) {
            synchronized (PairingDiagnostics.class) { put(row, "endpoint", endpoint); save(); }
        }
        public void http(String phase, int status, String serverDate) {
            synchronized (PairingDiagnostics.class) {
                put(row, phase + "HttpStatus", status);
                if (serverDate != null && serverDate.matches("[A-Za-z0-9,: +\\-]{1,64}")) put(row, "serverDate", serverDate);
                event(phase + "_response", "received", null);
            }
        }
        private void event(String value, String status, String exceptionClass) {
            synchronized (PairingDiagnostics.class) {
                if (!"running".equals(row.optString("status"))) return;
                stage = value; put(row, "stage", value);
                JSONObject event = new JSONObject(); put(event, "at", System.currentTimeMillis());
                put(event, "elapsedMs", (System.nanoTime() - startedNanos) / 1_000_000);
                put(event, "stage", value); put(event, "status", status);
                if (exceptionClass != null) put(event, "exceptionClass", exceptionClass);
                JSONArray events = row.optJSONArray("events"); events.put(event);
                while (events.length() > 40) events.remove(0); save();
            }
        }
        public String fail(Throwable error) {
            synchronized (PairingDiagnostics.class) {
                String code = classify(error, stage);
                event(stage, "failed", error.getClass().getSimpleName());
                put(row, "failureCode", code); finish("failed"); return code;
            }
        }
        public void finish(String status) {
            synchronized (PairingDiagnostics.class) { put(row, "status", status); put(row, "finishedAt", System.currentTimeMillis()); save(); }
        }
    }
}
