package app.kinvue.caregiver;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.CookieHandler;
import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/** On a computer and on a phone, whose HTTP is other code (KV-329). */
public class RelayRequestTest {

    private final List<String> heard = new CopyOnWriteArrayList<>();
    private final CountDownLatch arrived = new CountDownLatch(1);
    private volatile String answer = "";
    private volatile Charset sentAs = StandardCharsets.UTF_8;
    /** Heard whole and never answered: the connection is dropped. */
    private volatile String hangsUpOn = null;
    private ServerSocket server;

    @Before
    public void listen() throws Exception {
        server = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"));
        Thread thread = new Thread(() -> {
            while (!server.isClosed()) {
                try (Socket socket = server.accept()) {
                    // More than one on a connection, when the answer leaves it open.
                    for (String asked; !(asked = request(socket.getInputStream())).isEmpty(); ) {
                        heard.add(asked);
                        arrived.countDown();
                        if (hangsUpOn != null && asked.contains(hangsUpOn)) break;
                        if (answer.isEmpty()) {
                            // Never answers, until whoever asked hangs up.
                            while (socket.getInputStream().read() != -1);
                            break;
                        }
                        socket.getOutputStream().write(answer.getBytes(sentAs));
                        if (answer.contains("connection: close")) break;
                    }
                } catch (IOException closed) {
                    // The next one, or the end of the test.
                }
            }
        });
        thread.setDaemon(true);
        thread.start();
    }

    @After
    public void close() throws Exception {
        server.close();
    }

    private static String request(InputStream in) throws IOException {
        ByteArrayOutputStream head = new ByteArrayOutputStream();
        while (!text(head).endsWith("\r\n\r\n")) {
            int next = in.read();
            if (next == -1) break;
            head.write(next);
        }
        String text = text(head);
        for (String line : text.split("\r\n")) {
            if (line.toLowerCase().startsWith("content-length:")) {
                int length = Integer.parseInt(line.substring(line.indexOf(':') + 1).trim());
                byte[] body = new byte[length];
                new DataInputStream(in).readFully(body);
                text += new String(body, StandardCharsets.UTF_8);
            }
        }
        return text;
    }

    private static String text(ByteArrayOutputStream bytes) {
        return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
    }

    private static String http(String status, String headers, String body) {
        int length = body.getBytes(StandardCharsets.UTF_8).length;
        return "HTTP/1.1 " + status + "\r\n" + headers + "content-length: " + length + "\r\nconnection: close\r\n\r\n" + body;
    }

    private URL url(String path) throws IOException {
        return new URL("http://127.0.0.1:" + server.getLocalPort() + path);
    }

    @Test
    public void sendsWhatItIsGivenAndNothingOfThePhone() throws Exception {
        answer = http("200 OK", "", "{\"a\":\"é\"}");
        RelayRequest.Answer got = new RelayRequest().send(url("/v1/ack"), "POST", Map.of("x-key", "k"), "{\"through\":\"é\"}");
        assertEquals(new RelayRequest.Answer(200, "{\"a\":\"é\"}"), got);
        String sent = heard.get(0);
        assertTrue(sent, sent.startsWith("POST /v1/ack HTTP/1.1\r\n"));
        assertTrue(sent, sent.contains("x-key: k\r\n"));
        assertTrue(sent, sent.contains("User-Agent: Kinvue\r\n"));
        assertTrue(sent, sent.endsWith("\r\n\r\n{\"through\":\"é\"}"));
        assertFalse(sent, sent.toLowerCase().contains("cookie"));
    }

    @Test
    public void bringsNoCookieBackWhateverTheProcessKeepsThemIn() throws Exception {
        CookieHandler.setDefault(new CookieManager(null, CookiePolicy.ACCEPT_ALL));
        answer = http("200 OK", "set-cookie: who=you; path=/\r\n", "{}");
        for (int i = 0; i < 2; i++) new RelayRequest().send(url("/"), "GET", Map.of(), null);
        assertFalse(heard.get(1), heard.get(1).toLowerCase().contains("cookie"));
    }

    @Test
    public void handsOverARefusalWithItsWords() throws Exception {
        answer = http("410 Gone", "", "{\"status\":\"ended\"}");
        assertEquals(
            new RelayRequest.Answer(410, "{\"status\":\"ended\"}"),
            new RelayRequest().send(url("/"), "GET", Map.of(), null)
        );
        answer = http("204 No Content", "", "");
        assertEquals(new RelayRequest.Answer(204, ""), new RelayRequest().send(url("/"), "GET", Map.of(), null));
    }

    @Test
    public void doesNotPassOffADamagedAnswerAsText() throws Exception {
        sentAs = StandardCharsets.ISO_8859_1;
        answer = "HTTP/1.1 200 OK\r\ncontent-length: 1\r\nconnection: close\r\n\r\né";
        assertThrows(IOException.class, () -> new RelayRequest().send(url("/"), "GET", Map.of(), null));
        // A refusal is still one, and which.
        answer = "HTTP/1.1 502 Bad Gateway\r\ncontent-length: 1\r\nconnection: close\r\n\r\né";
        RelayRequest.Answer refused = new RelayRequest().send(url("/"), "GET", Map.of(), null);
        assertEquals(502, refused.status());
        assertEquals("", refused.body());
    }

    @Test
    public void followsNoRedirect() {
        answer = http("302 Found", "location: http://127.0.0.1:" + server.getLocalPort() + "/elsewhere\r\n", "");
        assertThrows(IOException.class, () -> new RelayRequest().send(url("/here"), "GET", Map.of(), null));
        assertEquals(1, heard.size());
    }

    @Test
    public void isNotSentASecondTimeByItself() throws Exception {
        // On a connection left open from the one before, which both a computer's HTTP and a phone's
        // make again for themselves when it drops, unless told the length.
        answer = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}";
        hangsUpOn = "POST /second";
        for (int i = 0; i < 5; i++) {
            heard.clear();
            new RelayRequest().send(url("/first"), "POST", Map.of(), "{}");
            assertThrows(IOException.class, () -> new RelayRequest().send(url("/second"), "POST", Map.of(), "{\"signed\":\"once\"}"));
            assertEquals(2, heard.size());
        }
    }

    @Test
    public void stopsWhereverItIs() throws Exception {
        RelayRequest request = new RelayRequest();
        Thread stopping = new Thread(() -> {
            try {
                arrived.await(10, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                return;
            }
            request.stop();
        });
        stopping.start();
        assertThrows(IOException.class, () -> request.send(url("/"), "GET", Map.of(), null));
        stopping.join();

        RelayRequest before = new RelayRequest();
        before.stop();
        assertThrows(IOException.class, () -> before.send(url("/"), "GET", Map.of(), null));
        assertEquals(1, heard.size());
    }

    @Test
    public void goesNowhereInTheClear() throws Exception {
        assertEquals("relay.example", RelayRequest.address("https://relay.example/v1/standing", false).getHost());
        for (String url : List.of("http://relay.example", "http://127.0.0.1:8787", "file:///etc/hosts", "x", "")) {
            assertThrows(url, IOException.class, () -> RelayRequest.address(url, false));
        }
        // Only a debug build, and only the computer it is plugged into.
        assertEquals(8787, RelayRequest.address("http://127.0.0.1:8787/v1", true).getPort());
        for (String url : List.of("http://relay.example", "http://127.0.0.1.example", "http://127.0.0.2", "http://[::1]", "http://localhost")) {
            assertThrows(url, IOException.class, () -> RelayRequest.address(url, true));
        }
    }
}
