package com.lightning.mod.server.web;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.BindException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;
import com.lightning.mod.core.session.ExportSceneWriter;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import com.sun.net.httpserver.HttpServer;

import cpw.mods.fml.common.FMLLog;

/**
 * SDE 内嵌 HTTP：classpath 静态工作台 + {@code /api/v1/*} REST。
 * 1.7.10 无 {@code MinecraftServer.addScheduledTask}；API 仅读写 {@code structure_exports/} 与工作区 JSON，在 HTTP 线程执行并对工作区加锁。
 */
public final class SdeWebServer {

    private static final Gson GSON_PRETTY = new GsonBuilder().setPrettyPrinting()
        .create();
    private static final Gson GSON = new Gson();
    private static final String WORKSPACE_FILE = "_sde_workspace.json";
    private static final String WEB_ROOT_PREFIX = "assets/lightning/web/";
    /** 工作区 JSON 并发读写（HTTP 线程直接访问文件，1.7.10 无 MC 主线程队列 API） */
    private static final Object WORKSPACE_IO_LOCK = new Object();

    /** 首选端口被占用时，依次尝试 preferred、preferred+1、… 的次数上限 */
    private static final int MAX_PORT_BIND_ATTEMPTS = 128;

    /** 单次 HTTP 请求体上限（32 MiB），防止恶意/异常大包耗尽堆内存。 */
    static final int MAX_BODY_BYTES = 32 * 1024 * 1024;

    /** 有界守护线程池大小与等待队列容量：避免单线程阻塞或无界排队耗尽内存。 */
    private static final int WORKER_THREADS = 4;
    private static final int WORKER_QUEUE_CAPACITY = 64;

    private static final AtomicInteger WORKER_SEQ = new AtomicInteger(1);

    private static SdeWebServer instance;

    /** 仅单测使用：重定向 structure_exports 根目录，不污染真实工作目录。 */
    private static volatile File exportDirOverride;

    private HttpServer httpServer;
    private ExecutorService executor;
    private String token = "";
    private int port;

    private SdeWebServer() {}

    public static synchronized SdeWebServer getInstance() {
        if (instance == null) {
            instance = new SdeWebServer();
        }
        return instance;
    }

    public static synchronized void start(int port, String authToken) throws IOException {
        getInstance().doStart(port, authToken == null ? "" : authToken);
    }

    public static synchronized void stopServer() {
        if (instance != null) {
            if (instance.httpServer != null) {
                instance.httpServer.stop(0);
                instance.httpServer = null;
            }
            if (instance.executor != null) {
                instance.executor.shutdownNow();
                instance.executor = null;
            }
            instance.port = 0;
        }
    }

    public static boolean isRunning() {
        return instance != null && instance.httpServer != null;
    }

    public static int getBoundPort() {
        return instance == null ? 0 : instance.port;
    }

    public static String getToken() {
        return instance == null ? "" : instance.token;
    }

    static synchronized void setExportDirForTesting(File dir) {
        exportDirOverride = dir;
    }

    private void doStart(int preferredPort, String authToken) throws IOException {
        stopServer();
        this.token = authToken;
        int base = Math.max(1, Math.min(preferredPort, 65535));
        InetAddress loopback = InetAddress.getByName("127.0.0.1");
        IOException last = null;
        for (int i = 0; i < MAX_PORT_BIND_ATTEMPTS; i++) {
            long candidate = (long) base + i;
            if (candidate > 65535L) {
                break;
            }
            int tryPort = (int) candidate;
            ExecutorService exec = null;
            HttpServer server = null;
            try {
                // 仅监听本机回环地址 127.0.0.1，避免将本地工作区 REST 接口暴露到局域网/公网。
                server = HttpServer.create(new InetSocketAddress(loopback, tryPort), 0);
                server.createContext("/", new RootHandler());
                exec = new ThreadPoolExecutor(
                    WORKER_THREADS,
                    WORKER_THREADS,
                    0L,
                    TimeUnit.MILLISECONDS,
                    new ArrayBlockingQueue<Runnable>(WORKER_QUEUE_CAPACITY),
                    new ThreadFactory() {

                        @Override
                        public Thread newThread(Runnable r) {
                            Thread t = new Thread(r, "sde-web-" + WORKER_SEQ.getAndIncrement());
                            t.setDaemon(true);
                            return t;
                        }
                    },
                    new ThreadPoolExecutor.CallerRunsPolicy());
                server.setExecutor(exec);
                server.start();
                this.httpServer = server;
                this.executor = exec;
                this.port = tryPort;
                if (tryPort != base) {
                    FMLLog.info("[SDE] Web: 首选端口 %d 不可用，已绑定 127.0.0.1:%d", base, tryPort);
                }
                return;
            } catch (IOException e) {
                if (server != null) {
                    server.stop(0);
                }
                if (exec != null) {
                    exec.shutdownNow();
                }
                last = e;
                if (isBindFailure(e) && i < MAX_PORT_BIND_ATTEMPTS - 1 && candidate < 65535L) {
                    continue;
                }
                throw e;
            }
        }
        if (last != null) {
            throw last;
        }
        throw new IOException("SDE Web: 无法绑定端口（自 " + base + " 起已尝试至 65535 或达 " + MAX_PORT_BIND_ATTEMPTS + " 次）");
    }

    private static boolean isBindFailure(IOException e) {
        Throwable t = e;
        while (t != null) {
            if (t instanceof BindException) {
                return true;
            }
            String m = t.getMessage();
            if (m != null) {
                String lower = m.toLowerCase(Locale.ROOT);
                if (lower.contains("address already in use") || lower.contains("in use")
                    || lower.contains("eaddrinuse")) {
                    return true;
                }
            }
            t = t.getCause();
        }
        return false;
    }

    /** 仅允许本机回环来源（127.0.0.1 / localhost / [::1]）的跨域请求。 */
    static boolean isAllowedCorsOrigin(String origin) {
        if (origin == null || origin.isEmpty()) {
            return false;
        }
        if (origin.indexOf('\r') >= 0 || origin.indexOf('\n') >= 0) {
            return false;
        }
        try {
            URI uri = URI.create(origin);
            String scheme = uri.getScheme();
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
                return false;
            }
            if (uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null) {
                return false;
            }
            String path = uri.getRawPath();
            if (path != null && !path.isEmpty()) {
                return false;
            }
            String host = uri.getHost();
            if (host == null || host.isEmpty()) {
                return false;
            }
            String lower = host.toLowerCase(Locale.ROOT);
            return "127.0.0.1".equals(lower) || "localhost".equals(lower)
                || "[::1]".equals(lower)
                || "::1".equals(lower);
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    private static void addCors(HttpExchange ex) {
        ex.getResponseHeaders()
            .set("Vary", "Origin");
        String origin = ex.getRequestHeaders()
            .getFirst("Origin");
        if (isAllowedCorsOrigin(origin)) {
            ex.getResponseHeaders()
                .set("Access-Control-Allow-Origin", origin);
            ex.getResponseHeaders()
                .set("Access-Control-Allow-Methods", "GET, PUT, PATCH, POST, OPTIONS");
            ex.getResponseHeaders()
                .set("Access-Control-Allow-Headers", "Authorization, Content-Type");
        }
    }

    private static boolean constantTimeEquals(String expected, String provided) {
        if (expected == null || provided == null) {
            return false;
        }
        return MessageDigest
            .isEqual(expected.getBytes(StandardCharsets.UTF_8), provided.getBytes(StandardCharsets.UTF_8));
    }

    private boolean isAuthorized(HttpExchange ex) {
        if (token.isEmpty()) return true;
        String auth = ex.getRequestHeaders()
            .getFirst("Authorization");
        if (auth != null && auth.startsWith("Bearer ")) {
            return constantTimeEquals(
                token,
                auth.substring(7)
                    .trim());
        }
        String q = ex.getRequestURI()
            .getQuery();
        if (q != null) {
            for (String part : q.split("&")) {
                int i = part.indexOf('=');
                if (i > 0 && "token".equals(part.substring(0, i))) {
                    try {
                        return constantTimeEquals(token, java.net.URLDecoder.decode(part.substring(i + 1), "UTF-8"));
                    } catch (java.io.UnsupportedEncodingException e) {
                        return false;
                    }
                }
            }
        }
        return false;
    }

    private static final class PayloadTooLargeException extends IOException {

        private static final long serialVersionUID = 1L;

        PayloadTooLargeException(String message) {
            super(message);
        }
    }

    private final class RootHandler implements HttpHandler {

        @Override
        public void handle(HttpExchange ex) throws IOException {
            addCors(ex);
            try {
                if ("OPTIONS".equals(ex.getRequestMethod())) {
                    ex.sendResponseHeaders(204, -1);
                    return;
                }
                String path = ex.getRequestURI()
                    .getPath();
                if (path == null) path = "/";
                if (path.startsWith("/api/v1")) {
                    if (!isAuthorized(ex)) {
                        sendJson(ex, 401, error("未授权"));
                        return;
                    }
                    handleApi(ex, path);
                } else {
                    handleStatic(ex, path);
                }
            } catch (PayloadTooLargeException e) {
                sendJson(ex, 413, error(e.getMessage()));
            } catch (Exception e) {
                sendJson(ex, 500, error(e.getMessage()));
            } finally {
                ex.close();
            }
        }
    }

    private static JsonObject error(String msg) {
        JsonObject o = new JsonObject();
        o.addProperty("error", msg == null ? "error" : msg);
        return o;
    }

    /**
     * 与导出写入器共享唯一文件名规则：允许合法 UTF-8 文件名（含中文），禁止路径穿越与内部保留名，
     * {@link #readExportJson} 再用 realPath 防符号链接逃逸。
     */
    private static boolean isSafeExportFileName(String name) {
        try {
            ExportSceneWriter.requireSafeExportJsonFileName(name);
            return true;
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    private static JsonElement parseJsonOrNull(String body) {
        if (body == null || body.trim()
            .isEmpty()) {
            return null;
        }
        try {
            return new JsonParser().parse(body);
        } catch (JsonParseException e) {
            return null;
        }
    }

    private void handleApi(HttpExchange ex, String path) throws Exception {
        String method = ex.getRequestMethod();
        if ("GET".equals(method) && "/api/v1/ping".equals(path)) {
            JsonObject o = new JsonObject();
            o.addProperty("ok", true);
            sendJson(ex, 200, o);
            return;
        }
        if ("GET".equals(method) && "/api/v1/exports".equals(path)) {
            JsonArray files = listExportFiles();
            JsonObject o = new JsonObject();
            o.add("files", files);
            sendJson(ex, 200, o);
            return;
        }
        if ("GET".equals(method) && path.startsWith("/api/v1/exports/")) {
            String name = path.substring("/api/v1/exports/".length());
            if (!isSafeExportFileName(name)) {
                sendJson(ex, 400, error("非法文件名"));
                return;
            }
            JsonElement data = readExportJson(name);
            if (data == null) {
                sendJson(ex, 404, error("文件不存在"));
                return;
            }
            sendJson(ex, 200, data);
            return;
        }
        if ("GET".equals(method) && "/api/v1/workspace/document".equals(path)) {
            JsonObject doc;
            synchronized (WORKSPACE_IO_LOCK) {
                doc = readWorkspaceDocument();
            }
            sendJson(ex, 200, doc);
            return;
        }
        if ("PUT".equals(method) && "/api/v1/workspace/document".equals(path)) {
            String body = readBodyUtf8(ex);
            JsonElement el = parseJsonOrNull(body);
            if (el == null || !el.isJsonObject()) {
                sendJson(ex, 400, error("PUT 体须为 JSON 对象"));
                return;
            }
            final JsonObject toWrite = el.getAsJsonObject();
            synchronized (WORKSPACE_IO_LOCK) {
                writeWorkspaceDocument(toWrite);
            }
            sendJson(ex, 200, new JsonObject());
            return;
        }
        if ("PATCH".equals(method) && "/api/v1/workspace/document".equals(path)) {
            String body = readBodyUtf8(ex);
            JsonElement el = parseJsonOrNull(body);
            if (el == null || !el.isJsonObject()) {
                sendJson(ex, 400, error("PATCH 体须为 JSON 对象"));
                return;
            }
            JsonObject root = el.getAsJsonObject();
            if (!root.has("patch") || !root.get("patch")
                .isJsonObject()) {
                sendJson(ex, 400, error("PATCH 体须含 patch 对象"));
                return;
            }
            JsonObject merged;
            synchronized (WORKSPACE_IO_LOCK) {
                merged = patchWorkspaceDocument(
                    root.get("patch")
                        .getAsJsonObject());
            }
            sendJson(ex, 200, merged);
            return;
        }
        sendJson(ex, 404, error("未知 API"));
    }

    private static String readBodyUtf8(HttpExchange ex) throws IOException {
        String contentLengthHeader = ex.getRequestHeaders()
            .getFirst("Content-Length");
        if (contentLengthHeader != null) {
            try {
                long declared = Long.parseLong(contentLengthHeader.trim());
                if (declared > MAX_BODY_BYTES) {
                    throw new PayloadTooLargeException("请求体超过大小上限（" + MAX_BODY_BYTES + " 字节）");
                }
            } catch (NumberFormatException ignored) {
                // 交由下方流式读取做精确字节计数
            }
        }
        try (InputStream in = ex.getRequestBody()) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            while ((n = in.read(buf)) >= 0) {
                total += n;
                if (total > MAX_BODY_BYTES) {
                    throw new PayloadTooLargeException("请求体超过大小上限（" + MAX_BODY_BYTES + " 字节）");
                }
                bos.write(buf, 0, n);
            }
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private void handleStatic(HttpExchange ex, String path) throws IOException {
        if (!"GET".equals(ex.getRequestMethod()) && !"HEAD".equals(ex.getRequestMethod())) {
            sendJson(ex, 405, error("Method Not Allowed"));
            return;
        }
        String rel = path;
        if (rel.isEmpty() || "/".equals(rel)) {
            rel = "/index.html";
        }
        if (!rel.startsWith("/")) rel = "/" + rel;
        if (rel.contains("..") || rel.indexOf('\\') >= 0 || rel.indexOf('\0') >= 0) {
            sendJson(ex, 403, error("Forbidden"));
            return;
        }
        String resourcePath = WEB_ROOT_PREFIX + rel.substring(1);
        InputStream rawStream = SdeWebServer.class.getClassLoader()
            .getResourceAsStream(resourcePath);
        if (rawStream == null) {
            sendJson(ex, 404, error("Not Found: " + rel));
            return;
        }
        byte[] data;
        try (InputStream in = rawStream) {
            data = readAllBytes(in);
        }
        String ctype = guessContentType(rel);
        ex.getResponseHeaders()
            .set("Content-Type", ctype);
        if ("HEAD".equals(ex.getRequestMethod())) {
            ex.sendResponseHeaders(200, -1);
            return;
        }
        ex.sendResponseHeaders(200, data.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(data);
        }
    }

    private static byte[] readAllBytes(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) >= 0) bos.write(buf, 0, n);
        return bos.toByteArray();
    }

    private static String guessContentType(String path) {
        String p = path.toLowerCase(Locale.ROOT);
        if (p.endsWith(".html")) return "text/html; charset=utf-8";
        if (p.endsWith(".js")) return "application/javascript; charset=utf-8";
        if (p.endsWith(".css")) return "text/css; charset=utf-8";
        if (p.endsWith(".json")) return "application/json; charset=utf-8";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".ico")) return "image/x-icon";
        return "application/octet-stream";
    }

    private static void sendJson(HttpExchange ex, int code, JsonElement json) throws IOException {
        byte[] data = GSON.toJson(json)
            .getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders()
            .set("Content-Type", "application/json; charset=utf-8");
        ex.sendResponseHeaders(code, data.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(data);
        }
    }

    private static File exportDir() {
        File override = exportDirOverride;
        return override != null ? override : new File("structure_exports");
    }

    private static File workspaceFile() {
        return new File(exportDir(), WORKSPACE_FILE);
    }

    private JsonArray listExportFiles() throws IOException {
        File dir = exportDir();
        if (!dir.isDirectory()) {
            return new JsonArray();
        }
        File[] all = dir.listFiles();
        if (all == null) {
            return new JsonArray();
        }
        List<File> list = new ArrayList<>();
        for (File f : all) {
            if (f.isFile() && isSafeExportFileName(f.getName())) {
                list.add(f);
            }
        }
        list.sort(Comparator.comparing(File::getName));
        JsonArray arr = new JsonArray();
        for (File f : list) {
            JsonObject o = new JsonObject();
            o.addProperty("name", f.getName());
            o.addProperty("size", f.length());
            arr.add(o);
        }
        return arr;
    }

    private JsonElement readExportJson(String name) throws IOException {
        Path baseDir = exportDir().toPath()
            .toAbsolutePath()
            .normalize();
        if (!Files.isDirectory(baseDir)) {
            return null;
        }
        Path realBase = baseDir.toRealPath();
        Path target = baseDir.resolve(name)
            .normalize();
        if (!target.startsWith(baseDir) || !baseDir.equals(target.getParent()) || !Files.isRegularFile(target)) {
            return null;
        }
        Path realTarget = target.toRealPath();
        if (!realTarget.startsWith(realBase)) {
            return null;
        }
        String text = new String(Files.readAllBytes(realTarget), StandardCharsets.UTF_8);
        return new JsonParser().parse(text);
    }

    private JsonObject readWorkspaceDocument() throws IOException {
        File f = workspaceFile();
        if (!f.isFile()) {
            return new JsonObject();
        }
        String text = new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
        JsonElement el = new JsonParser().parse(text);
        return el.isJsonObject() ? el.getAsJsonObject() : new JsonObject();
    }

    private void writeWorkspaceDocument(JsonObject doc) throws IOException {
        Path baseDir = exportDir().toPath()
            .toAbsolutePath()
            .normalize();
        Files.createDirectories(baseDir);
        Path realBase = baseDir.toRealPath();
        Path target = realBase.resolve(WORKSPACE_FILE)
            .normalize();
        if (Files.exists(target, LinkOption.NOFOLLOW_LINKS) && Files.isSymbolicLink(target)) {
            throw new IOException("拒绝写入符号链接工作区文件");
        }
        Path tmp = Files.createTempFile(realBase, ".sde-ws-", ".tmp");
        boolean moved = false;
        try {
            Files.write(
                tmp,
                GSON_PRETTY.toJson(doc)
                    .getBytes(StandardCharsets.UTF_8));
            if (Files.exists(target, LinkOption.NOFOLLOW_LINKS) && Files.isSymbolicLink(target)) {
                throw new IOException("拒绝覆盖符号链接工作区文件");
            }
            try {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
            }
            moved = true;
        } finally {
            if (!moved) {
                try {
                    Files.deleteIfExists(tmp);
                } catch (IOException ignored) {
                    // 尽力清理临时文件
                }
            }
        }
    }

    private JsonObject patchWorkspaceDocument(JsonObject patch) throws IOException {
        JsonObject base = readWorkspaceDocument();
        for (Map.Entry<String, JsonElement> e : patch.entrySet()) {
            base.add(e.getKey(), e.getValue());
        }
        writeWorkspaceDocument(base);
        return base;
    }
}
