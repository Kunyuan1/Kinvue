package app.kinvue.caregiver;

import android.Manifest;
import android.net.Uri;
import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/**
 * Everything the page asks of the phone (KV-327): the two places it keeps things, a way to the
 * relay, and the daily reminder (KV-43). {@code caregiver/shell/native.ts} is its other half. The only plugin
 * of ours that does anything, and of Capacitor's own only the one that keeps the page clear of the
 * phone's bars and keyboard is on.
 *
 * <p>Only {@link #read} waits for the unlock. A write or a removal tells nobody anything, and one on
 * its way as the screen goes dark is finished: a check-in is kept, or a deletion made, and not left
 * for whenever the app is next opened. So one can overtake a read that is waiting. That is safe
 * while whatever changes something kept has read it first, in one turn, as {@code shares.ts},
 * {@code check-ins.ts} and {@code pairing.ts} do. A write that did not would have to wait too.
 */
@CapacitorPlugin(
    name = "KinvuePhone",
    permissions = @Permission(alias = PhonePlugin.NOTIFICATIONS, strings = Manifest.permission.POST_NOTIFICATIONS)
)
public class PhonePlugin extends Plugin {

    static final String NOTIFICATIONS = "notifications";

    private interface Work {
        JSObject run() throws Exception;
    }

    private final ExecutorService network = Executors.newCachedThreadPool();
    private final Map<String, RelayRequest> asking = new ConcurrentHashMap<>();
    private AppLock lock;
    private Places places;
    private Reminder reminder;

    @Override
    public void load() {
        CaregiverApp app = CaregiverApp.of(getContext());
        lock = app.lock;
        places = app.places();
        reminder = app.reminder();
    }

    /** Waits for the phone's unlock: nothing kept reaches the page before it. */
    @PluginMethod
    public void read(PluginCall call) {
        lock.whenOpen(this, () ->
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
        String id = call.getString("id");
        if (id == null || id.isEmpty()) {
            call.reject("a request with no name to stop it by");
            return;
        }
        RelayRequest request = new RelayRequest();
        asking.put(id, request);
        // Named before it is begun, or a stop that came first would find nothing.
        boolean taken = on(network, call, () -> {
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
        if (!taken) asking.remove(id, request);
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

    @PluginMethod
    public void reminder(PluginCall call) {
        on(places.disk, call, this::reminding);
    }

    /**
     * Sets it, having asked to show notifications where Android has that asked (13 and later). Set
     * whatever is answered: allowed later, in the phone's settings, it comes.
     */
    @PluginMethod
    public void remindAt(PluginCall call) {
        boolean asks = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU;
        if (asks && getPermissionState(NOTIFICATIONS) != PermissionState.GRANTED) {
            requestPermissionForAlias(NOTIFICATIONS, call, "setReminder");
        } else setReminder(call);
    }

    @PermissionCallback
    private void setReminder(PluginCall call) {
        on(places.disk, call, () -> {
            reminder.set(call.getString("at"));
            return reminding();
        });
    }

    @PluginMethod
    public void remindNoMore(PluginCall call) {
        on(places.disk, call, () -> {
            reminder.off();
            return reminding();
        });
    }

    private JSObject reminding() throws Exception {
        JSObject told = new JSObject();
        String at = reminder.at();
        if (at != null) told.put("at", at);
        told.put("allowed", reminder.isAllowed());
        return told;
    }

    /** The page stays in the app: nothing it follows opens a browser, with what is in the address. */
    @Override
    public Boolean shouldOverrideLoad(Uri url) {
        boolean ours = "https".equals(url.getScheme()) && "localhost".equals(url.getAuthority());
        return ours ? null : Boolean.TRUE;
    }

    @Override
    protected void handleOnDestroy() {
        // What this page asked to read and is still waiting for: there is no page to tell.
        lock.forget(this);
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

    /** Whether it was taken on. If not, the page has been told. */
    private static boolean on(ExecutorService where, PluginCall call, Work work) {
        try {
            where.execute(() -> {
                try {
                    call.resolve(work.run());
                } catch (Exception e) {
                    call.reject(e.getClass().getSimpleName() + ": " + e.getMessage());
                }
            });
            return true;
        } catch (RejectedExecutionException closed) {
            // Asked by a page that is gone.
            call.reject("the app is closing");
            return false;
        }
    }
}
