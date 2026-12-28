package app.kinvue.caregiver;

import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Stands where Capacitor's own {@code WebView} plugin would (KV-327), and does nothing. That one
 * lets the page point the app at a page in another folder, and keep it pointed there the next
 * time it opens: how over-the-air updates put new JavaScript into a signed app, which KV-34
 * rules out. Capacitor has a setting to turn off its other plugins and none for this, but the
 * last plugin registered under a name is the one there is.
 */
@CapacitorPlugin(name = "WebView")
public class NoWebViewPlugin extends Plugin {}
