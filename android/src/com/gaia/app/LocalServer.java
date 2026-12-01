package com.gaia.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.AssetManager;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 极小的本地静态服务器：把 assets/web 下的 web 产物以 http://127.0.0.1:&lt;port&gt; 暴露出来。
 * 用 http 而不是 file:// 的原因：Chromium WebView 在 file:// origin 下不保证 IndexedDB 可用，
 * 而对话与附件都存在 IndexedDB 里。
 *
 * 它只做两件事：发静态文件、发运行期配置。业务逻辑一律在 web 源码里。
 */
public final class LocalServer {

    /**
     * 固定端口：浏览器存储（localStorage / IndexedDB）按 origin 隔离，
     * 端口一变 origin 就变，历史对话会"看不见"。
     *
     * 这一版固定用 47831。旧版 dialog-shell 的数据在 47821 那个 origin 下，
     * 换包名覆盖安装后不会自动继承（两边的 WebView 存储本来就分开）；旧数据留在手机上不动。
     */
    private static final int PREFERRED_PORT = 47831;
    private static final int PORT_TRIES = 12;

    /**
     * 同源转发端点。有些第三方中转站会拒绝浏览器发起的请求（看到 Origin 就 403，或不返回 CORS 头），
     * 页面里的 fetch 因此整条失败。这里由原生把请求转出去：服务端对服务端，不带 Origin，也没有 CORS 可言。
     * 目标地址放在 X-Gaia-Target 头里，其余头与请求体原样透传；响应按块回写（SSE 要能边收边发）。
     */
    private static final String PROXY_PATH = "/__gaia/proxy";
    private static final String PROXY_PING_PATH = "/__gaia/proxy/ping";
    private static final String PROXY_TARGET_HEADER = "x-gaia-target";
    /** 透传给上游的请求头（小写）；Origin / Referer 故意不带 */
    private static final String[] PROXY_FORWARD_HEADERS = {
            "authorization", "x-api-key", "anthropic-version", "anthropic-beta",
            "content-type", "accept", "user-agent"
    };
    /** 上游读超时：流式回复可能在思考阶段长时间不出字 */
    private static final int PROXY_READ_TIMEOUT_MS = 600000;

    /**
     * 后台输出用的「原生缓存流」。
     *
     * 页面被切到后台后，Chromium 会掐掉 WebView 里那条流的读取（实测：切走后几秒就没有新块，
     * 回前台直接 network error），所以流必须由原生进程自己收：open 起流并缓冲，read 按偏移取字节。
     * 切走/黑屏期间网页读不到东西没关系，原生一直在收；回到前台接着读，回复就是完整的。
     */
    private static final String STREAM_PING_PATH = "/__gaia/stream/ping";
    private static final String STREAM_OPEN_PATH = "/__gaia/stream/open";
    private static final String STREAM_READ_PATH = "/__gaia/stream/read";
    private static final String STREAM_CLOSE_PATH = "/__gaia/stream/close";
    /** 单条流最多缓冲这么多字节，超过就不再收（正常回复远小于它） */
    private static final int STREAM_BUFFER_LIMIT = 16 * 1024 * 1024;
    /** 已经说完、没人来取的流最多留这么久；还在收的流放宽（后台长回复可能很久没人读） */
    private static final long STREAM_IDLE_TTL_MS = 10 * 60 * 1000L;
    /** 还在收流却一直没人读：超这么久判定为孤儿，主动断掉 */
    private static final long STREAM_RUNNING_TTL_MS = 30 * 60 * 1000L;

    private final AssetManager assets;
    private final SharedPreferences prefs;
    private final Map<String, String> mime = new HashMap<String, String>();

    private ServerSocket serverSocket;
    private ExecutorService pool;
    /** 缓存流的泵线程：一条流占一个线程直到上游说完 */
    private ExecutorService streamPool;
    private final Map<String, BufferedStream> streams =
            new java.util.concurrent.ConcurrentHashMap<String, BufferedStream>();
    private final java.util.concurrent.atomic.AtomicLong streamSeq =
            new java.util.concurrent.atomic.AtomicLong(1);
    private int port = 0;
    private volatile boolean running = false;
    /** 由 MainActivity 在启动时写入，供配置下发使用 */
    public static volatile String appVersion = "1.0.0";

    public LocalServer(Context context) {
        this.assets = context.getApplicationContext().getAssets();
        this.prefs = context.getApplicationContext().getSharedPreferences("gaia", Context.MODE_PRIVATE);

        mime.put("html", "text/html; charset=utf-8");
        mime.put("js", "application/javascript; charset=utf-8");
        mime.put("mjs", "application/javascript; charset=utf-8");
        mime.put("css", "text/css; charset=utf-8");
        mime.put("json", "application/json; charset=utf-8");
        mime.put("map", "application/json; charset=utf-8");
        mime.put("svg", "image/svg+xml");
        mime.put("png", "image/png");
        mime.put("jpg", "image/jpeg");
        mime.put("jpeg", "image/jpeg");
        mime.put("gif", "image/gif");
        mime.put("webp", "image/webp");
        mime.put("ico", "image/x-icon");
        mime.put("ttf", "font/ttf");
        mime.put("otf", "font/otf");
        mime.put("woff", "font/woff");
        mime.put("woff2", "font/woff2");
        mime.put("wasm", "application/wasm");
        mime.put("txt", "text/plain; charset=utf-8");
        mime.put("pdf", "application/pdf");
    }

    public synchronized int start() throws IOException {
        if (running) {
            return port;
        }
        IOException lastError = null;
        for (int candidate = PREFERRED_PORT; candidate < PREFERRED_PORT + PORT_TRIES; candidate++) {
            try {
                serverSocket = new ServerSocket(candidate, 32, InetAddress.getByName("127.0.0.1"));
                break;
            } catch (IOException e) {
                lastError = e;
                serverSocket = null;
            }
        }
        if (serverSocket == null) {
            try {
                serverSocket = new ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"));
            } catch (IOException e) {
                throw lastError != null ? lastError : e;
            }
        }
        port = serverSocket.getLocalPort();
        running = true;
        // 转发一条流式回复会占住一个线程直到说完，比纯静态服务需要更多并发
        pool = Executors.newFixedThreadPool(16);
        streamPool = Executors.newCachedThreadPool();
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                loop();
            }
        }, "gaia-http");
        t.setDaemon(true);
        t.start();
        return port;
    }

    public int getPort() {
        return port;
    }

    public void stop() {
        running = false;
        try {
            if (serverSocket != null) {
                serverSocket.close();
            }
        } catch (IOException ignored) {
        }
        if (pool != null) {
            pool.shutdownNow();
        }
        if (streamPool != null) {
            streamPool.shutdownNow();
        }
        for (BufferedStream job : streams.values()) {
            job.abort();
        }
        streams.clear();
    }

    private void loop() {
        while (running) {
            Socket socket = null;
            try {
                socket = serverSocket.accept();
            } catch (IOException e) {
                if (!running) {
                    return;
                }
                continue;
            }
            final Socket s = socket;
            pool.execute(new Runnable() {
                @Override
                public void run() {
                    handle(s);
                }
            });
        }
    }

    private void handle(Socket socket) {
        try {
            socket.setSoTimeout(20000);
            InputStream in = socket.getInputStream();
            // 请求头与请求体都从裸字节流读：转发要原样带上请求体（JSON 与 multipart 都可能），
            // 用 BufferedReader 读头部会把请求体的字节提前吞进缓冲里，之后就读不到了。
            ByteArrayOutputStream headBuf = new ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            int headEnd = -1;
            while (headEnd < 0) {
                int read = in.read(chunk);
                if (read <= 0) {
                    return;
                }
                headBuf.write(chunk, 0, read);
                byte[] snapshot = headBuf.toByteArray();
                headEnd = indexOfHeaderEnd(snapshot, snapshot.length);
            }
            byte[] buffered = headBuf.toByteArray();
            String[] lines = new String(buffered, 0, headEnd, StandardCharsets.ISO_8859_1).split("\r\n");
            String[] parts = lines.length > 0 ? lines[0].split(" ") : new String[0];
            if (parts.length < 2) {
                return;
            }
            String method = parts[0].toUpperCase(Locale.US);
            String path = parts[1];
            int q = path.indexOf('?');
            String query = q >= 0 ? path.substring(q + 1) : "";
            if (q >= 0) {
                path = path.substring(0, q);
            }
            int h = path.indexOf('#');
            if (h >= 0) {
                path = path.substring(0, h);
            }
            path = URLDecoder.decode(path, "UTF-8");
            Map<String, String> headers = parseHeaders(lines);
            byte[] body = readBody(in, buffered, headEnd + 4, headers);
            OutputStream out = socket.getOutputStream();

            if (path.contains("..")) {
                respondText(out, method, 400, "text/plain; charset=utf-8", "bad request");
                return;
            }

            if (PROXY_PING_PATH.equals(path)) {
                respondText(out, method, 200, "text/plain; charset=utf-8", "gaia-proxy");
                return;
            }

            if (PROXY_PATH.equals(path)) {
                proxy(out, method, headers, body);
                return;
            }

            // 后台输出：原生缓存流（页面切走/黑屏时由原生把流收好，回来按偏移取）
            if (STREAM_PING_PATH.equals(path)) {
                respondText(out, method, 200, "text/plain; charset=utf-8", "gaia-stream");
                return;
            }
            if (STREAM_OPEN_PATH.equals(path)) {
                openStream(out, headers, body);
                return;
            }
            if (STREAM_READ_PATH.equals(path)) {
                readStream(out, method, query);
                return;
            }
            if (STREAM_CLOSE_PATH.equals(path)) {
                closeStream(out, method, query);
                return;
            }

            if ("/__gaia/config.js".equals(path)) {
                respondText(out, method, 200,
                        "application/javascript; charset=utf-8", configJs());
                return;
            }

            if ("/".equals(path) || path.isEmpty()) {
                serveFile(out, method, "web/index.html", "text/html; charset=utf-8");
                return;
            }

            String ext = extOf(path);
            String type = mime.get(ext);
            if (type == null) {
                type = "application/octet-stream";
            }
            if (exists("web" + path)) {
                serveFile(out, method, "web" + path, type);
                return;
            }
            // SPA 回退：不带扩展名的路径一律交给 index.html
            if (ext.isEmpty() || "html".equals(ext)) {
                serveFile(out, method, "web/index.html", "text/html; charset=utf-8");
                return;
            }
            respondText(out, method, 404, "text/plain; charset=utf-8", "not found");
        } catch (Exception ignored) {
        } finally {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
    }

    private boolean exists(String assetPath) {
        try {
            InputStream in = assets.open(assetPath);
            in.close();
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    /** CRLFCRLF 的位置（请求头结束处）；没找到返回 -1 */
    private static int indexOfHeaderEnd(byte[] buf, int length) {
        for (int i = 3; i < length; i++) {
            if (buf[i - 3] == '\r' && buf[i - 2] == '\n' && buf[i - 1] == '\r' && buf[i] == '\n') {
                return i - 3;
            }
        }
        return -1;
    }

    /** 头名统一转小写，便于查找；重复头保留第一个 */
    private static Map<String, String> parseHeaders(String[] lines) {
        Map<String, String> headers = new LinkedHashMap<String, String>();
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon > 0) {
                String name = lines[i].substring(0, colon).trim().toLowerCase(Locale.US);
                if (!headers.containsKey(name)) {
                    headers.put(name, lines[i].substring(colon + 1).trim());
                }
            }
        }
        return headers;
    }

    /** 按 Content-Length 读请求体；已经在缓冲里的部分先取走，不足再继续读 */
    private static byte[] readBody(InputStream in, byte[] buffered, int bodyStart,
                                   Map<String, String> headers) throws IOException {
        int length = 0;
        String declared = headers.get("content-length");
        if (declared != null) {
            try {
                length = Integer.parseInt(declared.trim());
            } catch (NumberFormatException ignored) {
                length = 0;
            }
        }
        if (length <= 0) {
            return new byte[0];
        }
        byte[] body = new byte[length];
        int already = buffered.length - bodyStart;
        int copied = Math.min(already, length);
        if (copied > 0) {
            System.arraycopy(buffered, bodyStart, body, 0, copied);
        }
        int read = copied;
        while (read < length) {
            int n = in.read(body, read, length - read);
            if (n <= 0) {
                break;
            }
            read += n;
        }
        return body;
    }

    /**
     * 原样转发到 X-Gaia-Target 指定的地址。
     * 关键点：从原生发起，所以没有 Origin / Referer，也没有 CORS 预检；
     * 响应边读边写并 flush，流式（SSE）回复才能像直连一样逐块到达页面。
     */
    private void proxy(OutputStream out, String method, Map<String, String> headers, byte[] body) {
        String target = headers.get(PROXY_TARGET_HEADER);
        if (target == null || target.trim().isEmpty()) {
            respondQuietly(out, method, 400, "text/plain; charset=utf-8", "missing target");
            return;
        }
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(target.trim()).openConnection();
            connection.setRequestMethod(method);
            connection.setConnectTimeout(20000);
            connection.setReadTimeout(PROXY_READ_TIMEOUT_MS);
            connection.setInstanceFollowRedirects(false);
            // 不跟上游协商压缩，免得多一层解压
            connection.setRequestProperty("Accept-Encoding", "identity");
            for (String name : PROXY_FORWARD_HEADERS) {
                String value = headers.get(name);
                if (value != null && !value.isEmpty()) {
                    connection.setRequestProperty(name, value);
                }
            }
            boolean sendBody = body.length > 0 && !"GET".equals(method) && !"HEAD".equals(method);
            if (sendBody) {
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(body.length);
                OutputStream upstream = connection.getOutputStream();
                upstream.write(body);
                upstream.flush();
                upstream.close();
            }

            int status = connection.getResponseCode();
            String type = connection.getContentType();
            StringBuilder head = new StringBuilder();
            head.append("HTTP/1.1 ").append(status).append(' ')
                    .append(status >= 200 && status < 300 ? "OK" : "Error").append("\r\n");
            head.append("Content-Type: ")
                    .append(type == null ? "application/octet-stream" : type).append("\r\n");
            head.append("Cache-Control: no-store\r\n");
            head.append("Access-Control-Allow-Origin: *\r\n");
            // 不写 Content-Length：由关闭连接界定结尾，中途才能持续下发
            head.append("Connection: close\r\n\r\n");
            out.write(head.toString().getBytes(StandardCharsets.US_ASCII));
            out.flush();

            InputStream upstream = null;
            try {
                upstream = connection.getInputStream();
            } catch (IOException e) {
                upstream = connection.getErrorStream();
            }
            if (upstream != null) {
                byte[] buf = new byte[4096];
                int n;
                while ((n = upstream.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    out.flush();
                }
                upstream.close();
            }
            out.flush();
        } catch (Exception e) {
            respondQuietly(out, method, 502, "text/plain; charset=utf-8",
                    "proxy failed: " + e.getClass().getSimpleName()
                            + (e.getMessage() == null ? "" : ": " + e.getMessage()));
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    /**
     * 开一条原生缓存流：请求体原样发给上游，先把响应头拿到手（状态码不对能立刻回给页面），
     * 之后由泵线程一直收进缓冲，页面用 /stream/read 按偏移取。
     */
    private void openStream(OutputStream out, Map<String, String> headers, byte[] body) {
        String target = headers.get(PROXY_TARGET_HEADER);
        if (target == null || target.trim().isEmpty()) {
            respondQuietly(out, "POST", 400, "text/plain; charset=utf-8", "missing target");
            return;
        }
        HttpURLConnection connection = null;
        try {
            connection = openUpstream(target.trim(), headers, body);
            int status = connection.getResponseCode();
            String type = connection.getContentType();
            String contentType = type == null ? "application/octet-stream" : type;
            if (status < 200 || status >= 300) {
                String text = readText(status >= 400 ? connection.getErrorStream() : connection.getInputStream());
                connection.disconnect();
                respondJson(out, 200, streamJson(null, status, contentType, text));
                return;
            }
            if (!contentType.toLowerCase(Locale.US).contains("text/event-stream")) {
                String text = readText(connection.getInputStream());
                connection.disconnect();
                respondJson(out, 200, streamJson(null, status, contentType, text));
                return;
            }
            sweepStreams();
            final BufferedStream job = new BufferedStream(
                    "s" + streamSeq.getAndIncrement(), connection, status, contentType);
            streams.put(job.id, job);
            android.util.Log.i("Gaia", "stream " + job.id + " opened status=" + status
                    + " type=" + contentType);
            streamPool.execute(new Runnable() {
                @Override
                public void run() {
                    pump(job);
                }
            });
            respondJson(out, 200, streamJson(job.id, status, contentType, ""));
        } catch (Exception e) {
            if (connection != null) {
                connection.disconnect();
            }
            // 本地端点自己出错：让页面回落成直连 fetch（502 只在页面的原生通道里出现）
            respondQuietly(out, "POST", 502, "text/plain; charset=utf-8",
                    "stream open failed: " + e.getClass().getSimpleName());
        }
    }

    /** 把上游的字节一直收进缓冲，直到上游关闭或出错 */
    private void pump(BufferedStream job) {
        InputStream in = null;
        try {
            in = job.connection.getInputStream();
        } catch (IOException e) {
            try {
                in = job.connection.getErrorStream();
            } catch (Exception ignored) {
                in = null;
            }
        }
        if (in == null) {
            job.finish("error", "上游没有返回内容");
            return;
        }
        byte[] buf = new byte[8192];
        try {
            int n;
            while ((n = in.read(buf)) > 0) {
                if (job.closed) {
                    return;
                }
                job.append(buf, n);
            }
            android.util.Log.i("Gaia", "stream " + job.id + " done bytes=" + job.size());
            job.finish("done", "");
        } catch (Exception e) {
            android.util.Log.i("Gaia", "stream " + job.id + " broke after " + job.size()
                    + " bytes: " + e.getClass().getName() + ": " + e.getMessage());
            if (!job.closed) {
                job.finish("error", e.getClass().getSimpleName()
                        + (e.getMessage() == null ? "" : ": " + e.getMessage()));
            }
        } finally {
            try {
                in.close();
            } catch (IOException ignored) {
            }
            try {
                job.connection.disconnect();
            } catch (Exception ignored) {
            }
        }
    }

    /** 按偏移取缓冲里的字节；状态、服务端状态码与错误走响应头 */
    private void readStream(OutputStream out, String method, String query) {
        String id = queryParam(query, "id");
        int offset = intParam(query, "offset");
        BufferedStream job = id == null ? null : streams.get(id);
        if (job == null) {
            respondQuietly(out, method, 404, "text/plain; charset=utf-8", "missing stream");
            return;
        }
        job.touch();
        byte[] chunk = job.readFrom(offset);
        try {
            StringBuilder head = new StringBuilder();
            head.append("HTTP/1.1 200 OK\r\n");
            head.append("Content-Type: application/octet-stream\r\n");
            head.append("Content-Length: ").append(chunk.length).append("\r\n");
            head.append("Cache-Control: no-store\r\n");
            head.append("X-Gaia-Stream-State: ").append(job.state).append("\r\n");
            head.append("X-Gaia-Stream-Status: ").append(job.status).append("\r\n");
            head.append("X-Gaia-Stream-Type: ").append(headerSafe(job.contentType)).append("\r\n");
            head.append("X-Gaia-Stream-Error: ").append(headerSafe(job.error)).append("\r\n");
            head.append("Connection: close\r\n\r\n");
            out.write(head.toString().getBytes(StandardCharsets.US_ASCII));
            if (!"HEAD".equals(method) && chunk.length > 0) {
                out.write(chunk);
            }
            out.flush();
        } catch (IOException ignored) {
        }
    }

    /** 收掉一条流：主动取消（用户点停止、页面卸载）或正常读完后清理 */
    private void closeStream(OutputStream out, String method, String query) {
        String id = queryParam(query, "id");
        BufferedStream job = id == null ? null : streams.remove(id);
        if (job != null) {
            android.util.Log.i("Gaia", "stream " + id + " closed by page, bytes=" + job.size());
            job.abort();
        }
        respondQuietly(out, method, 200, "text/plain; charset=utf-8", "ok");
    }

    /** 没人读、或者早就结束的流：超过 TTL 丢掉，避免刷新页面后残留占内存 */
    private void sweepStreams() {
        long now = System.currentTimeMillis();
        for (Map.Entry<String, BufferedStream> entry : streams.entrySet()) {
            BufferedStream job = entry.getValue();
            long idle = now - job.lastTouched;
            boolean orphan = "running".equals(job.state)
                    ? idle > STREAM_RUNNING_TTL_MS
                    : idle > STREAM_IDLE_TTL_MS;
            if (orphan) {
                streams.remove(entry.getKey());
                job.abort();
            }
        }
    }

    private HttpURLConnection openUpstream(String target, Map<String, String> headers, byte[] body)
            throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(target).openConnection();
        connection.setRequestMethod("POST");
        connection.setConnectTimeout(20000);
        connection.setReadTimeout(PROXY_READ_TIMEOUT_MS);
        connection.setInstanceFollowRedirects(false);
        connection.setRequestProperty("Accept-Encoding", "identity");
        for (String name : PROXY_FORWARD_HEADERS) {
            String value = headers.get(name);
            if (value != null && !value.isEmpty()) {
                connection.setRequestProperty(name, value);
            }
        }
        connection.setDoOutput(true);
        connection.setFixedLengthStreamingMode(body.length);
        OutputStream upstream = connection.getOutputStream();
        try {
            upstream.write(body);
            upstream.flush();
        } finally {
            upstream.close();
        }
        return connection;
    }

    private static String streamJson(String id, int status, String type, String body) {
        StringBuilder sb = new StringBuilder();
        sb.append('{');
        sb.append("\"id\":").append(id == null ? "null" : jsonString(id)).append(',');
        sb.append("\"status\":").append(status).append(',');
        sb.append("\"type\":").append(jsonString(type)).append(',');
        sb.append("\"body\":").append(jsonString(body == null ? "" : body));
        sb.append('}');
        return sb.toString();
    }

    /** 严格的 JSON 字符串转义：错误体里可能有引号、换行、制表符 */
    private static String jsonString(String raw) {
        if (raw == null) {
            return "\"\"";
        }
        StringBuilder sb = new StringBuilder(raw.length() + 16);
        sb.append('"');
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            switch (c) {
                case '"':
                    sb.append("\\\"");
                    break;
                case '\\':
                    sb.append("\\\\");
                    break;
                case '\n':
                    sb.append("\\n");
                    break;
                case '\r':
                    sb.append("\\r");
                    break;
                case '\t':
                    sb.append("\\t");
                    break;
                case '\b':
                    sb.append("\\b");
                    break;
                case '\f':
                    sb.append("\\f");
                    break;
                default:
                    if (c < 0x20) {
                        sb.append(String.format(Locale.US, "\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                    break;
            }
        }
        sb.append('"');
        return sb.toString();
    }

    private void respondJson(OutputStream out, int status, String json) {
        try {
            respondText(out, "POST", status, "application/json; charset=utf-8", json);
        } catch (IOException ignored) {
        }
    }

    /** 读一小段文本用于报错：错误体一般就是 JSON，不必设上限读个没完 */
    private static String readText(InputStream in) {
        if (in == null) {
            return "";
        }
        try {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0 && buffer.size() < 65536) {
                buffer.write(buf, 0, n);
            }
            return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        } finally {
            try {
                in.close();
            } catch (IOException ignored) {
            }
        }
    }

    private static String queryParam(String query, String name) {
        if (query == null || query.isEmpty()) {
            return null;
        }
        for (String pair : query.split("&")) {
            int eq = pair.indexOf('=');
            String key = eq >= 0 ? pair.substring(0, eq) : pair;
            if (key.equals(name)) {
                try {
                    return URLDecoder.decode(eq >= 0 ? pair.substring(eq + 1) : "", "UTF-8");
                } catch (Exception e) {
                    return null;
                }
            }
        }
        return null;
    }

    private static int intParam(String query, String name) {
        String raw = queryParam(query, name);
        if (raw == null) {
            return 0;
        }
        try {
            int value = Integer.parseInt(raw.trim());
            return Math.max(0, value);
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    /** 响应头只能是 ISO-8859-1：错误文本（可能带中文）先 URL 编码，页面再解开 */
    private static String headerSafe(String raw) {
        if (raw == null || raw.isEmpty()) {
            return "";
        }
        try {
            return java.net.URLEncoder.encode(raw, "UTF-8");
        } catch (Exception e) {
            return "";
        }
    }

    /** 一条被原生存着的流：上游连接 + 已收字节 + 状态 */
    private static final class BufferedStream {
        final String id;
        final HttpURLConnection connection;
        final int status;
        final String contentType;
        private final ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        volatile String state = "running";
        volatile String error = "";
        volatile long lastTouched = System.currentTimeMillis();
        volatile boolean closed = false;

        BufferedStream(String id, HttpURLConnection connection, int status, String contentType) {
            this.id = id;
            this.connection = connection;
            this.status = status;
            this.contentType = contentType;
        }

        void touch() {
            lastTouched = System.currentTimeMillis();
        }

        synchronized void append(byte[] bytes, int length) {
            int room = STREAM_BUFFER_LIMIT - buffer.size();
            if (room <= 0) {
                return;
            }
            buffer.write(bytes, 0, Math.min(length, room));
        }

        synchronized byte[] readFrom(int offset) {
            byte[] all = buffer.toByteArray();
            if (offset >= all.length) {
                return new byte[0];
            }
            return java.util.Arrays.copyOfRange(all, Math.max(0, offset), all.length);
        }

        synchronized int size() {
            return buffer.size();
        }

        void finish(String nextState, String message) {
            state = nextState;
            error = message == null ? "" : message;
            touch();
        }

        void abort() {
            closed = true;
            try {
                connection.disconnect();
            } catch (Exception ignored) {
            }
        }
    }

    private void respondQuietly(OutputStream out, String method, int status, String type, String text) {
        try {
            respondText(out, method, status, type, text);
        } catch (IOException ignored) {
        }
    }

    private void serveFile(OutputStream out, String method, String assetPath, String type)
            throws IOException {
        InputStream in = assets.open(assetPath);
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[16384];
        int read;
        while ((read = in.read(chunk)) > 0) {
            buffer.write(chunk, 0, read);
        }
        in.close();
        byte[] body = buffer.toByteArray();
        writeHead(out, 200, type, body.length);
        if (!"HEAD".equals(method)) {
            out.write(body);
        }
        out.flush();
    }

    private void respondText(OutputStream out, String method, int status, String type, String text)
            throws IOException {
        byte[] body = text.getBytes(StandardCharsets.UTF_8);
        writeHead(out, status, type, body.length);
        if (!"HEAD".equals(method)) {
            out.write(body);
        }
        out.flush();
    }

    private void writeHead(OutputStream out, int status, String type, int length)
            throws IOException {
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(status).append(' ').append(status == 200 ? "OK" : "Error").append("\r\n");
        sb.append("Content-Type: ").append(type).append("\r\n");
        sb.append("Content-Length: ").append(length).append("\r\n");
        sb.append("Cache-Control: no-store\r\n");
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Connection: close\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
    }

    private String extOf(String path) {
        int slash = path.lastIndexOf('/');
        int dot = path.lastIndexOf('.');
        if (dot <= slash || dot < 0) {
            return "";
        }
        return path.substring(dot + 1).toLowerCase(Locale.US);
    }

    /** 运行期配置：形状与 web/src/features/host/contract.ts 的 HostConfig 一一对应 */
    private String configJs() {
        String apiBase = prefs.getString("apiBase", "");
        String apiKey = prefs.getString("apiKey", "");
        String userName = prefs.getString("userName", "");
        StringBuilder sb = new StringBuilder();
        sb.append("window.__GAIA_CONFIG__={");
        sb.append("apiBase:").append(apiBase.trim().isEmpty() ? "null" : quote(apiBase.trim())).append(',');
        sb.append("apiKey:").append(apiKey.isEmpty() ? "null" : quote(apiKey)).append(',');
        // 角色库在 web 侧（IndexedDB），原生不再持有；这里保持空数组占位契约
        sb.append("roles:[],");
        sb.append("activeRole:\"\",");
        sb.append("user:{name:").append(quote(userName)).append(",avatar:null},");
        sb.append("flags:{},");
        int triggerTurns = prefs.getInt("memoryTriggerTurns", 0);
        if (triggerTurns > 0) {
            sb.append("memoryTriggerTurns:").append(triggerTurns).append(',');
        }
        int keepTurns = prefs.getInt("memoryKeepTurns", 0);
        if (keepTurns > 0) {
            sb.append("memoryKeepTurns:").append(keepTurns).append(',');
        }
        sb.append("appVersion:").append(quote(appVersion)).append("};");
        return sb.toString();
    }

    /** JS 字符串字面量转义，供其他原生代码复用 */
    public static String quoteJs(String raw) {
        return quote(raw);
    }

    private static String quote(String raw) {
        if (raw == null) {
            return "\"\"";
        }
        return "\"" + raw.replace("\\", "\\\\").replace("\"", "\\\"")
                .replace("\n", "\\n").replace("\r", "") + "\"";
    }
}
