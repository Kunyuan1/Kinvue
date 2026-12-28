package app.kinvue.caregiver;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.CookieHandler;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * One request to the relay (KV-327), made here because the page may not: the relay grants no web
 * origin anything. HTTPS alone, no redirect followed, no cookie, nothing cached.
 */
final class RelayRequest {

    record Answer(int status, String body) {}

    /** The page's own limit is {@code ANSWER_WAIT_MS}, for the whole of it; this is each wait's. */
    static final int WAIT_MS = 60_000;

    /** A mailbox at its fullest is about 17 MB (`relay-client.ts`), and the page holds it to that. */
    static final int MAX_BYTES = 20 * 1024 * 1024;

    private HttpURLConnection connection;
    private boolean stopped = false;

    /**
     * Refuses anything but HTTPS. {@code tryingOut} is a debug build, which may also reach a relay
     * on the computer it is plugged into. The page says the same in words, before it asks
     * ({@code relayAddress} in {@code relay-client.ts}), and `shell.test.ts` holds the two together.
     */
    static URL address(String url, boolean tryingOut) throws IOException {
        URL parsed = new URL(url);
        boolean secure = "https".equals(parsed.getProtocol());
        boolean here = tryingOut && "http".equals(parsed.getProtocol()) && "127.0.0.1".equals(parsed.getHost());
        if (!secure && !here) throw new IOException("the relay is reached over https alone");
        return parsed;
    }

    Answer send(URL url, String method, Map<String, String> headers, String body) throws IOException {
        // A connection takes its cookies from whatever the whole process was given, and Capacitor's
        // own cookie plugin gives it one that keeps them all. It is turned off in the
        // configuration; this does not rest on that. Here, before each one is made, and not once as
        // the app starts: that would miss whatever put one in place later (review of #328).
        CookieHandler.setDefault(null);
        HttpURLConnection to = (HttpURLConnection) url.openConnection();
        synchronized (this) {
            if (stopped) throw new IOException("stopped");
            connection = to;
        }
        try {
            to.setInstanceFollowRedirects(false);
            to.setUseCaches(false);
            to.setConnectTimeout(WAIT_MS);
            to.setReadTimeout(WAIT_MS);
            to.setRequestMethod(method);
            // Left alone it names the phone's model and its Android, to whoever runs the relay.
            to.setRequestProperty("User-Agent", "Kinvue");
            to.setRequestProperty("Accept-Encoding", "identity");
            for (Map.Entry<String, String> header : headers.entrySet()) {
                to.setRequestProperty(header.getKey(), header.getValue());
            }
            if (body != null) {
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                to.setDoOutput(true);
                // Of a set length, so it is never sent a second time by itself: it is signed for once.
                to.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = to.getOutputStream()) {
                    out.write(bytes);
                }
            }
            int status = to.getResponseCode();
            if (status < 200 || (status >= 300 && status < 400)) {
                throw new IOException("the relay answered " + status);
            }
            try (InputStream in = status >= 400 ? to.getErrorStream() : to.getInputStream()) {
                return new Answer(status, in == null ? "" : text(in, status));
            }
        } finally {
            to.disconnect();
        }
    }

    /** Ends it, wherever it is: {@link #send} throws. */
    void stop() {
        HttpURLConnection to;
        synchronized (this) {
            stopped = true;
            to = connection;
        }
        if (to != null) to.disconnect();
    }

    private static String text(InputStream in, int status) throws IOException {
        ByteArrayOutputStream all = new ByteArrayOutputStream();
        byte[] some = new byte[16 * 1024];
        for (int n; (n = in.read(some)) != -1; ) {
            if (all.size() + n > MAX_BYTES) throw new IOException("the relay's answer is too long");
            all.write(some, 0, n);
        }
        // Strictly: damage put right with a stand-in character would read as something forged.
        try {
            return StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(all.toByteArray())).toString();
        } catch (CharacterCodingException damaged) {
            // A refusal is told by its number, whatever a server in front of the relay wrote under it.
            if (status >= 400) return "";
            throw damaged;
        }
    }
}
