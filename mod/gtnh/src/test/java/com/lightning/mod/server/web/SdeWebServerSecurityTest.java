package com.lightning.mod.server.web;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/**
 * {@link SdeWebServer} 安全加固测试：回环绑定、CORS 源限制、鉴权、畸形 JSON 400、请求体大小上限 413、导出路径防穿越。
 */
public class SdeWebServerSecurityTest {

    private static final String TEST_TOKEN = "test-secret-token-1234";

    private Path tempDir;
    private int boundPort;

    private static final class RawResponse {

        final int status;
        final Map<String, String> headers;
        final String body;

        RawResponse(int status, Map<String, String> headers, String body) {
            this.status = status;
            this.headers = headers;
            this.body = body;
        }

        String header(String name) {
            return headers.get(name.toLowerCase(Locale.ROOT));
        }
    }

    @Before
    public void setUp() throws Exception {
        tempDir = Files.createTempDirectory("sde-web-sec-test");
        SdeWebServer.setExportDirForTesting(tempDir.toFile());
        int freePort;
        try (ServerSocket ss = new ServerSocket(0)) {
            freePort = ss.getLocalPort();
        }
        SdeWebServer.start(freePort, TEST_TOKEN);
        boundPort = SdeWebServer.getBoundPort();
        assertTrue(SdeWebServer.isRunning());
    }

    @After
    public void tearDown() {
        SdeWebServer.stopServer();
        SdeWebServer.setExportDirForTesting(null);
        if (tempDir != null) {
            deleteRecursively(tempDir.toFile());
        }
    }

    @Test
    public void corsAllowsOnlyLoopbackOrigins() {
        assertTrue(SdeWebServer.isAllowedCorsOrigin("http://127.0.0.1:37564"));
        assertTrue(SdeWebServer.isAllowedCorsOrigin("http://localhost:5173"));
        assertTrue(SdeWebServer.isAllowedCorsOrigin("https://[::1]:8443"));
        assertFalse(SdeWebServer.isAllowedCorsOrigin("https://evil.example"));
        assertFalse(SdeWebServer.isAllowedCorsOrigin("http://127.0.0.1.evil.example"));
        assertFalse(SdeWebServer.isAllowedCorsOrigin("http://localhost/path"));
        assertFalse(SdeWebServer.isAllowedCorsOrigin("null"));
        assertFalse(SdeWebServer.isAllowedCorsOrigin(""));
    }

    @Test
    public void authAndCorsHeadersEnforcedOverLoopback() throws Exception {
        // 无 token => 401；外域 Origin 不下发 ACAO
        RawResponse unauth = sendRaw("GET", "/api/v1/ping", null, "https://evil.example", null);
        assertEquals(401, unauth.status);
        assertNull("非回环 Origin 不得下发 Access-Control-Allow-Origin", unauth.header("Access-Control-Allow-Origin"));
        assertEquals("Origin", unauth.header("Vary"));

        // 错误 token => 401；回环 Origin 可下发 ACAO
        RawResponse wrong = sendRaw("GET", "/api/v1/ping", "Bearer wrong-token", "http://127.0.0.1:5173", null);
        assertEquals(401, wrong.status);
        assertEquals("http://127.0.0.1:5173", wrong.header("Access-Control-Allow-Origin"));

        // 正确 Bearer token + 回环 Origin => 200
        RawResponse ok = sendRaw("GET", "/api/v1/ping", "Bearer " + TEST_TOKEN, "http://localhost:5173", null);
        assertEquals(200, ok.status);
        assertEquals("http://localhost:5173", ok.header("Access-Control-Allow-Origin"));
        assertTrue(ok.body.contains("\"ok\":true"));

        // query token 同样支持
        RawResponse queryOk = sendRaw("GET", "/api/v1/ping?token=" + TEST_TOKEN, null, null, null);
        assertEquals(200, queryOk.status);
    }

    @Test
    public void invalidJsonOnPutAndPatchReturns400Not500() throws Exception {
        RawResponse badPut = sendRaw("PUT", "/api/v1/workspace/document", "Bearer " + TEST_TOKEN, null, "{not valid");
        assertEquals(400, badPut.status);

        RawResponse nonObjPatch = sendRaw("PATCH", "/api/v1/workspace/document", "Bearer " + TEST_TOKEN, null, "[]");
        assertEquals(400, nonObjPatch.status);

        RawResponse brokenPatch = sendRaw(
            "PATCH",
            "/api/v1/workspace/document",
            "Bearer " + TEST_TOKEN,
            null,
            "{\"patch\":");
        assertEquals(400, brokenPatch.status);

        // 合法 PUT + PATCH 仍正常工作
        RawResponse putOk = sendRaw("PUT", "/api/v1/workspace/document", "Bearer " + TEST_TOKEN, null, "{\"a\":1}");
        assertEquals(200, putOk.status);
        RawResponse patchOk = sendRaw(
            "PATCH",
            "/api/v1/workspace/document",
            "Bearer " + TEST_TOKEN,
            null,
            "{\"patch\":{\"b\":2}}");
        assertEquals(200, patchOk.status);
        assertTrue(patchOk.body.contains("\"a\":1"));
        assertTrue(patchOk.body.contains("\"b\":2"));
    }

    @Test
    public void oversizedContentLengthReturns413() throws Exception {
        long overLimit = (long) SdeWebServer.MAX_BODY_BYTES + 1024L;
        try (Socket sock = new Socket("127.0.0.1", boundPort)) {
            sock.setSoTimeout(5000);
            String req = "PUT /api/v1/workspace/document HTTP/1.1\r\n" + "Host: 127.0.0.1:"
                + boundPort
                + "\r\n"
                + "Authorization: Bearer "
                + TEST_TOKEN
                + "\r\n"
                + "Content-Length: "
                + overLimit
                + "\r\n"
                + "Connection: close\r\n\r\n";
            OutputStream out = sock.getOutputStream();
            out.write(req.getBytes(StandardCharsets.US_ASCII));
            out.flush();

            String response = readAsciiStatusLine(sock.getInputStream());
            assertTrue("超大 Content-Length 应返回 413，实际响应: " + response, response.startsWith("HTTP/1.1 413"));
        }
    }

    @Test
    public void exportEndpointServesValidFileAndRejectsTraversalOrMissing() throws Exception {
        // 服务端写出 → 客户端接收校验 → 工作台列出与读取 全链路往返一致
        String[] validBaseNames = { "demo", "v1.0", "高炉_v2.9" };
        for (String base : validBaseNames) {
            com.lightning.mod.core.session.ExportSession.get()
                .setOutputName(base);
            File written = com.lightning.mod.core.session.ExportSceneWriter
                .writeTextTo(tempDir.toFile(), base, "{\"name\":\"" + base + "\"}");
            String fileName = com.lightning.mod.core.session.ExportSceneWriter
                .requireSafeExportJsonFileName(written.getName());
            String encoded = java.net.URLEncoder.encode(fileName, "UTF-8")
                .replace("+", "%20");
            RawResponse got = sendRaw("GET", "/api/v1/exports/" + encoded, "Bearer " + TEST_TOKEN, null, null);
            assertEquals("服务端写出与工作台读取应一致通过: " + fileName, 200, got.status);
            assertTrue(got.body.contains(base));
        }

        RawResponse listResp = sendRaw("GET", "/api/v1/exports", "Bearer " + TEST_TOKEN, null, null);
        assertEquals(200, listResp.status);
        assertTrue(listResp.body.contains("demo.json"));
        assertTrue(listResp.body.contains("v1.0.json"));
        assertTrue(listResp.body.contains("高炉_v2.9.json"));

        RawResponse missing = sendRaw("GET", "/api/v1/exports/nonexistent.json", "Bearer " + TEST_TOKEN, null, null);
        assertEquals(404, missing.status);

        RawResponse traversal = sendRaw("GET", "/api/v1/exports/..%5Csecret.json", "Bearer " + TEST_TOKEN, null, null);
        assertEquals(400, traversal.status);

        RawResponse reservedWs = sendRaw(
            "GET",
            "/api/v1/exports/_sde_workspace.json",
            "Bearer " + TEST_TOKEN,
            null,
            null);
        assertEquals(400, reservedWs.status);

        RawResponse trailingDot = sendRaw("GET", "/api/v1/exports/v1..json", "Bearer " + TEST_TOKEN, null, null);
        assertEquals(400, trailingDot.status);
    }

    private RawResponse sendRaw(String method, String path, String auth, String origin, String body)
        throws IOException {
        byte[] bodyBytes = body == null ? new byte[0] : body.getBytes(StandardCharsets.UTF_8);
        try (Socket sock = new Socket("127.0.0.1", boundPort)) {
            sock.setSoTimeout(5000);
            StringBuilder req = new StringBuilder();
            req.append(method)
                .append(' ')
                .append(path)
                .append(" HTTP/1.1\r\n");
            req.append("Host: 127.0.0.1:")
                .append(boundPort)
                .append("\r\n");
            if (auth != null) {
                req.append("Authorization: ")
                    .append(auth)
                    .append("\r\n");
            }
            if (origin != null) {
                req.append("Origin: ")
                    .append(origin)
                    .append("\r\n");
            }
            if (body != null) {
                req.append("Content-Type: application/json; charset=utf-8\r\n");
                req.append("Content-Length: ")
                    .append(bodyBytes.length)
                    .append("\r\n");
            }
            req.append("Connection: close\r\n\r\n");

            OutputStream out = sock.getOutputStream();
            out.write(
                req.toString()
                    .getBytes(StandardCharsets.US_ASCII));
            if (bodyBytes.length > 0) {
                out.write(bodyBytes);
            }
            out.flush();

            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            InputStream in = sock.getInputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) >= 0) {
                bos.write(buf, 0, n);
            }
            String full = new String(bos.toByteArray(), StandardCharsets.UTF_8);
            int split = full.indexOf("\r\n\r\n");
            String head = split >= 0 ? full.substring(0, split) : full;
            String respBody = split >= 0 ? full.substring(split + 4) : "";
            String[] lines = head.split("\r\n");
            String[] statusParts = lines[0].split(" ");
            int code = statusParts.length >= 2 ? Integer.parseInt(statusParts[1]) : 0;
            Map<String, String> headers = new HashMap<String, String>();
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon > 0) {
                    headers.put(
                        lines[i].substring(0, colon)
                            .trim()
                            .toLowerCase(Locale.ROOT),
                        lines[i].substring(colon + 1)
                            .trim());
                }
            }
            return new RawResponse(code, headers, respBody);
        }
    }

    private static String readAsciiStatusLine(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[128];
        int total = 0;
        int n;
        while (total < 512 && (n = in.read(buf, 0, Math.min(buf.length, 512 - total))) >= 0) {
            bos.write(buf, 0, n);
            total += n;
            String current = new String(bos.toByteArray(), StandardCharsets.US_ASCII);
            if (current.contains("\r\n")) {
                return current;
            }
        }
        return new String(bos.toByteArray(), StandardCharsets.US_ASCII);
    }

    private static void deleteRecursively(File f) {
        File[] kids = f.listFiles();
        if (kids != null) {
            for (File k : kids) {
                deleteRecursively(k);
            }
        }
        f.delete();
    }
}
