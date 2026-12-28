package app.kinvue.caregiver;

import android.net.Uri;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/**
 * Everything the page asks of the phone (KV-327): the two places it keeps things, and a way to
 * the relay. {@code caregiver/shell/native.ts} is its other half. The only plugin there is.
 */
@CapacitorPlugin(name = "KinvuePhone")
public class PhonePlugin extends Plugin {

    private interface Work {
        JSObject run() throws Exception;
    }

    private final ExecutorService network = Executors.newCachedThreadPool();
    private final Map<String, RelayRequest> asking = new ConcurrentHashMap<>();
    private Places places;

    @Override
    public void load() {
        // Left out of every backup by Android itself, and out of reach of the page's own requests:
        // Capacitor serves it the ordinary folders at an address, whether or not this is locked.
        places = Places.under(getContext().getNoBackupFilesDir(), new PhoneKey());
    }

    /** Waits for the phone's unlock: nothing kept reaches the page before it. */
    @PluginMethod
    public void read(PluginCall call) {
        MainActivity.LOCK.whenOpen(() ->
            on(places.disk, call, () -> {
                String text = place(call).read(name(call));
                JSObject kept = new JSObject();
                kept.put("kept", text != null);
                if (text != null) kept.put("text", text);
                return kept;
            })
        );
    }

    @PluginMethod
    public void write(PluginCall call) {
        on(places.disk, call, () -> {
            String text = call.getString("text");
            if (text == null) throw new IllegalArgumentException("no text to keep");
            place(call).write(name(call), text);
            return new JSObject();
        });
    }

    @PluginMethod
    public void remove(PluginCall call) {
        on(places.disk, call, () -> {
            place(call).remove(name(call));
            return new JSObject();
        });
    }

    @PluginMethod
    public void request(PluginCall call) {
        String id = call.getString("id", "");
        RelayRequest request = new RelayRequest();
        asking.put(id, request);
        on(network, call, () -> {
            try {
                RelayRequest.Answer answer = request.send(
                    RelayRequest.address(call.getString("url", ""), BuildConfig.DEBUG),
                    call.getString("method", "GET"),
                    headers(call),
                    call.getString("body")
                );
                JSObject told = new JSObject();
                told.put("status", answer.status());
                told.put("body", answer.body());
                return told;
            } finally {
                // This one, and not another a page loaded since gave the same name.
                asking.remove(id, request);
            }
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        RelayRequest request = asking.remove(call.getString("id", ""));
        // Off this thread: closing a connection is itself a word to the network.
        if (request != null) {
            try {
                network.execute(request::stop);
            } catch (RejectedExecutionException closed) {
                // The app is closing, and what was asked ends with it or by its own limit.
            }
        }
        call.resolve();
    }

    /** The page stays in the app: nothing it follows opens a browser, with what is in the address. */
    @Override
    public Boolean shouldOverrideLoad(Uri url) {
        boolean ours = "https".equals(url.getScheme()) && "localhost".equals(url.getAuthority());
        return ours ? null : Boolean.TRUE;
    }

    @Override
    protected void handleOnDestroy() {
        network.shutdown();
    }

    private Kept place(PluginCall call) {
        String place = call.getString("place", "");
        if ("secrets".equals(place)) return places.secrets;
        if ("files".equals(place)) return places.files;
        throw new IllegalArgumentException("not a place to keep things");
    }

    private static String name(PluginCall call) {
        return call.getString("name", "");
    }

    private static Map<String, String> headers(PluginCall call) {
        Map<String, String> headers = new HashMap<>();
        JSObject given = call.getObject("headers", new JSObject());
        for (Iterator<String> names = given.keys(); names.hasNext(); ) {
            String name = names.next();
            headers.put(name, given.getString(name));
        }
        return headers;
    }

    private static void on(ExecutorService where, PluginCall call, Work work) {
        try {
            where.execute(() -> {
                try {
                    call.resolve(work.run());
                } catch (Exception e) {
                    call.reject(e.getClass().getSimpleName() + ": " + e.getMessage());
                }
            });
        } catch (RejectedExecutionException closed) {
            // Asked by a page that is gone.
            call.reject("the app is closing");
        }
    }
}
