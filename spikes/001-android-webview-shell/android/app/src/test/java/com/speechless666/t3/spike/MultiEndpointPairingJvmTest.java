package com.speechless666.t3.spike;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.PrintWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.concurrent.TimeUnit;
import static org.junit.Assert.*;

/** Remembered LAN addresses: one pinned certificate, many dialable origins. */
public class MultiEndpointPairingJvmTest {
    private static PairingState stored(String... endpoints) throws Exception {
        JSONArray list = new JSONArray();
        for (String endpoint : endpoints) list.put(endpoint);
        return PairingState.parse(new JSONObject().put("version",2).put("endpoints",list)
            .put("certificateSha256","a".repeat(64)).put("libraryId","library")
            .put("deviceId","12345678-1234-1234-1234-123456789abc").put("token","a".repeat(43)).toString());
    }
    @Test public void legacyVaultMigratesToAnEndpointList() throws Exception {
        PairingState legacy = PairingState.parse(new JSONObject().put("version",1).put("endpoint","https://192.168.1.2")
            .put("certificateSha256","a".repeat(64)).put("libraryId","library")
            .put("deviceId","12345678-1234-1234-1234-123456789abc").put("token","a".repeat(43)).toString());
        assertEquals(1,legacy.transports.size());
        assertEquals("https://192.168.1.2",legacy.transport.endpoint);
        JSONObject migrated = legacy.serialize();
        assertEquals(2,migrated.getInt("version"));
        assertEquals(1,migrated.getJSONArray("endpoints").length());
        assertEquals("https://192.168.1.2",migrated.getJSONArray("endpoints").getString(0));
        PairingState parsed = PairingState.parse(migrated.toString());
        assertEquals(legacy.serialize().toString(),parsed.serialize().toString());
    }
    @Test public void endpointListIsOrderedBoundedAndDeduplicated() throws Exception {
        PairingState state = stored("https://192.168.1.2","https://192.168.1.3","https://192.168.1.2");
        assertEquals(2,state.transports.size());
        assertEquals("https://192.168.1.2",state.transport.endpoint);
        JSONArray tooMany = new JSONArray(); for (int index=0;index<17;index++) tooMany.put("https://192.168.1."+index);
        try { PairingState.parse(new JSONObject().put("version",2).put("endpoints",tooMany)
            .put("certificateSha256","a".repeat(64)).put("libraryId","library")
            .put("deviceId","12345678-1234-1234-1234-123456789abc").put("token","a".repeat(43)).toString()); fail("Unbounded endpoint list admitted"); }
        catch (IllegalArgumentException expected) { }
    }
    @Test public void readsFallThroughToTheNextRememberedAddress() throws Exception {
        Process child = startFixture(null);
        BufferedReader reader = new BufferedReader(new InputStreamReader(child.getInputStream(),StandardCharsets.UTF_8));
        PrintWriter writer = new PrintWriter(child.getOutputStream(),true,StandardCharsets.UTF_8);
        try {
            PairingState paired = PairingState.claim(reader.readLine());
            String live = paired.transport.endpoint;
            String host = java.net.URI.create(live).getHost();
            String dead = "https://"+host+":1"; // closed port on the same host: a real connect failure
            PairingState multi = PairingState.parse(new JSONObject().put("version",2).put("endpoints",new JSONArray().put(dead).put(live))
                .put("certificateSha256",paired.pin).put("libraryId",paired.libraryId)
                .put("deviceId",paired.deviceId).put("token",paired.token).toString());
            assertEquals(dead,multi.transport.endpoint);
            PinnedLanTransport.Result result = multi.request("/api/sync/capabilities","GET",null,null);
            assertEquals(200,result.status);
            assertEquals(live,multi.transport.endpoint);
            multi.verify();
            assertEquals(live,multi.transport.endpoint);
        } finally { writer.println("{\"action\":\"close\"}"); if(!child.waitFor(15,TimeUnit.SECONDS))child.destroyForcibly(); }
    }
    @Test public void pinnedCertificateAcceptsAnAddressOutsideItsSan() throws Exception {
        Process child = startFixture("1");
        BufferedReader reader = new BufferedReader(new InputStreamReader(child.getInputStream(),StandardCharsets.UTF_8));
        PrintWriter writer = new PrintWriter(child.getOutputStream(),true,StandardCharsets.UTF_8);
        try {
            JSONObject fixture = new JSONObject(reader.readLine());
            assertNotEquals("The certificate must not name the dialable address",fixture.getString("san"),fixture.getString("dial"));
            PairingState paired = PairingState.claim(fixture.getJSONObject("payload").toString());
            paired.verify();
            assertTrue(paired.transport.endpoint,paired.transport.endpoint.contains(fixture.getString("dial")));
            assertEquals(200,paired.transport.request("/api/sync/capabilities","GET",null,null,paired.token).status);
        } finally { writer.println("{\"action\":\"close\"}"); if(!child.waitFor(15,TimeUnit.SECONDS))child.destroyForcibly(); }
    }
    @Test public void addingAnAddressKeepsAuthorityButATokenOrPinChangeStopsIt() throws Exception {
        PairingState expected = stored("https://192.168.1.2");
        PairingState added = stored("https://192.168.1.2","https://192.168.1.3");
        assertTrue(BackgroundTransferWorker.sameAuthority(added,expected));
        JSONObject changedToken = new JSONObject(expected.serialize().toString()).put("token","b".repeat(43));
        assertFalse(BackgroundTransferWorker.sameAuthority(PairingState.parse(changedToken.toString()),expected));
        JSONObject changedPin = new JSONObject(expected.serialize().toString()).put("certificateSha256","b".repeat(64));
        assertFalse(BackgroundTransferWorker.sameAuthority(PairingState.parse(changedPin.toString()),expected));
        JSONObject changedDevice = new JSONObject(expected.serialize().toString()).put("deviceId","aaaaaaaa-1234-1234-1234-123456789abc");
        assertFalse(BackgroundTransferWorker.sameAuthority(PairingState.parse(changedDevice.toString()),expected));
    }
    private static Process startFixture(String sanMismatch) throws Exception {
        String repository = System.getenv("T3_TEST_REPO"); assertNotNull("T3_TEST_REPO must point to the isolated fixture repository",repository);
        ProcessBuilder builder = new ProcessBuilder("node",Path.of(repository,"apps/server/node_modules/tsx/dist/cli.mjs").toString(),Path.of(repository,"apps/server/tests/fixtures/secure-pairing-native.mts").toString()).redirectError(ProcessBuilder.Redirect.INHERIT);
        if (sanMismatch != null) builder.environment().put("T3_PAIRING_SAN_MISMATCH",sanMismatch);
        return builder.start();
    }
}
