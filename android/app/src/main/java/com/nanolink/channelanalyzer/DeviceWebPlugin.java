package com.nanolink.channelanalyzer;

import android.content.ContentValues;
import android.net.Uri;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import java.security.MessageDigest;

/**
 * Runs the device's OWN web pages in a hidden WebView so that the page's JavaScript does exactly what it does in a
 * browser (change channel with the Wireless form's "Change" button, run the Speed Test tool). The app only fills
 * fields and clicks, through {@code eval}. Restrictions: private LAN addresses only, navigation limited to the same
 * host and port, HTTPS only when the certificate matches the pin the user approved, JS dialogs are auto-accepted.
 */
@CapacitorPlugin(name = "DeviceWeb")
public class DeviceWebPlugin extends Plugin {

    // Several hidden pages can stay open at once (e.g. "link" for Wireless and "test" for Speed Test), so a campaign
    // changes the channel in one and measures in the other without reloading either.
    private final Map<String, WebView> webs = new HashMap<>();
    private final Map<String, PluginCall> pendingOpens = new HashMap<>();
    private final Map<String, Runnable> loadTimeouts = new HashMap<>();
    private String pin = "";
    private String allowedHost = "";
    private int allowedPort = -1;
    private final Handler handler = new Handler(Looper.getMainLooper());

    @PluginMethod
    public void open(final PluginCall call) {
        final String viewId = call.getString("id", "main");
        final String urlText = call.getString("url", "");
        final String tlsPin = call.getString("tlsPin", "");
        final JSArray cookies = call.getArray("cookies", new JSArray());
        final int timeoutMs = call.getInt("timeoutMs", 40000);
        final URL url;
        try {
            url = new URL(urlText);
            AirOsHttpCore.requirePrivateLan(url);
        } catch (Exception error) {
            call.reject(AirOsHttpCore.safeMessage(error));
            return;
        }
        if ("https".equalsIgnoreCase(url.getProtocol()) && (tlsPin == null || tlsPin.isEmpty())) {
            call.reject("HTTPS needs an approved certificate pin.");
            return;
        }
        getActivity().runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    destroyWeb(viewId, false);
                    pin = tlsPin == null ? "" : AirOsHttpCore.normalizeFingerprint(tlsPin);
                    allowedHost = url.getHost();
                    allowedPort = url.getPort() == -1 ? url.getDefaultPort() : url.getPort();
                    pendingOpens.put(viewId, call);
                    CookieManager manager = CookieManager.getInstance();
                    manager.setAcceptCookie(true);
                    String origin = url.getProtocol() + "://" + url.getHost() + (url.getPort() == -1 ? "" : ":" + url.getPort()) + "/";
                    for (int i = 0; i < cookies.length(); i += 1) {
                        String cookie = cookies.optString(i, "");
                        if (!cookie.isEmpty()) manager.setCookie(origin, cookie);
                    }
                    manager.flush();

                    final WebView web = new WebView(getContext());
                    webs.put(viewId, web);
                    WebSettings settings = web.getSettings();
                    settings.setJavaScriptEnabled(true);
                    settings.setDomStorageEnabled(true);
                    settings.setAllowFileAccess(false);
                    settings.setAllowContentAccess(false);
                    settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
                    web.setAlpha(0.01f);
                    web.setWebChromeClient(new AutoAcceptChrome());
                    web.setWebViewClient(new GuardedClient(viewId));
                    getActivity().addContentView(web, new ViewGroup.LayoutParams(2, 2));
                    Runnable timeout = new Runnable() {
                        @Override
                        public void run() { finishOpen(viewId, false, "Page load timed out."); }
                    };
                    loadTimeouts.put(viewId, timeout);
                    handler.postDelayed(timeout, timeoutMs);
                    web.loadUrl(urlText);
                } catch (Exception error) {
                    pendingOpens.remove(viewId);
                    call.reject(AirOsHttpCore.safeMessage(error));
                }
            }
        });
    }

    @PluginMethod
    public void eval(final PluginCall call) {
        final String script = call.getString("script", "");
        final String viewId = call.getString("id", "main");
        getActivity().runOnUiThread(new Runnable() {
            @Override
            public void run() {
                final WebView web = webs.get(viewId);
                if (web == null) {
                    call.reject("No page is open.");
                    return;
                }
                web.evaluateJavascript(script, new android.webkit.ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String value) {
                        JSObject result = new JSObject();
                        result.put("value", value == null ? "null" : value);
                        call.resolve(result);
                    }
                });
            }
        });
    }

    @PluginMethod
    public void close(final PluginCall call) {
        final String viewId = call.getString("id", "");
        getActivity().runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (viewId.isEmpty()) destroyAll(); else destroyWeb(viewId, true);
                call.resolve();
            }
        });
    }

    /** Saves a text file in the phone's Downloads so it can be sent from the Files app (no permission needed). */
    @PluginMethod
    public void saveText(final PluginCall call) {
        final String name = call.getString("name", "");
        final String text = call.getString("text", "");
        if (!name.matches("[A-Za-z0-9._-]{1,80}")) {
            call.reject("Invalid file name.");
            return;
        }
        try {
            byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
            String where;
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                values.put(MediaStore.MediaColumns.MIME_TYPE, "text/plain");
                values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                Uri uri = getContext().getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new java.io.IOException("Could not create the file in Downloads.");
                try (OutputStream out = getContext().getContentResolver().openOutputStream(uri)) {
                    if (out == null) throw new java.io.IOException("Could not open the file.");
                    out.write(bytes);
                }
                where = "Download/" + name;
            } else {
                File dir = getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (dir == null) throw new java.io.IOException("No storage available.");
                if (!dir.exists() && !dir.mkdirs()) throw new java.io.IOException("Could not create the folder.");
                File file = new File(dir, name);
                try (OutputStream out = new FileOutputStream(file)) {
                    out.write(bytes);
                }
                where = file.getAbsolutePath();
            }
            JSObject result = new JSObject();
            result.put("path", where);
            result.put("bytes", bytes.length);
            call.resolve(result);
        } catch (Exception error) {
            call.reject(AirOsHttpCore.safeMessage(error));
        }
    }

    @Override
    protected void handleOnDestroy() {
        destroyAll();
        super.handleOnDestroy();
    }

    /* ───────────── internals (UI thread) ───────────── */

    private void finishOpen(String viewId, boolean ok, String message) {
        Runnable timeout = loadTimeouts.remove(viewId);
        if (timeout != null) handler.removeCallbacks(timeout);
        PluginCall call = pendingOpens.remove(viewId);
        if (call == null) return;
        if (ok) call.resolve();
        else call.reject(message);
    }

    private void destroyWeb(String viewId, boolean clearCookiesWhenLast) {
        Runnable timeout = loadTimeouts.remove(viewId);
        if (timeout != null) handler.removeCallbacks(timeout);
        pendingOpens.remove(viewId);
        WebView web = webs.remove(viewId);
        if (web != null) {
            try {
                web.stopLoading();
                View parent = (View) web.getParent();
                if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(web);
                web.destroy();
            } catch (Exception ignored) {
                // best effort
            }
        }
        if (clearCookiesWhenLast && webs.isEmpty()) clearCookies();
    }

    private void destroyAll() {
        for (String id : new ArrayList<>(webs.keySet())) destroyWeb(id, false);
        clearCookies();
    }

    private void clearCookies() {
        try {
            CookieManager.getInstance().removeAllCookies(null);
            CookieManager.getInstance().flush();
        } catch (Exception ignored) {
            // best effort
        }
    }

    private boolean sameOrigin(Uri uri) {
        if (uri == null || uri.getHost() == null) return false;
        int port = uri.getPort() == -1 ? ("https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80) : uri.getPort();
        return uri.getHost().equals(allowedHost) && port == allowedPort;
    }

    private final class GuardedClient extends WebViewClient {
        private final String viewId;

        GuardedClient(String viewId) {
            this.viewId = viewId;
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return !sameOrigin(request.getUrl()); // true = block navigation away from the device
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (pendingOpens.containsKey(viewId)) finishOpen(viewId, true, "");
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler sslHandler, SslError error) {
            try {
                if (!pin.isEmpty()) {
                    Bundle state = SslCertificate.saveState(error.getCertificate());
                    byte[] der = state.getByteArray("x509-certificate");
                    if (der != null) {
                        byte[] digest = MessageDigest.getInstance("SHA-256").digest(der);
                        StringBuilder hex = new StringBuilder();
                        for (byte b : digest) hex.append(String.format("%02X", b));
                        if (hex.toString().equals(pin)) {
                            sslHandler.proceed();
                            return;
                        }
                    }
                }
            } catch (Exception ignored) {
                // fall through to cancel
            }
            sslHandler.cancel();
            if (pendingOpens.containsKey(viewId)) finishOpen(viewId, false, "Certificate does not match the approved pin.");
        }
    }

    private static final class AutoAcceptChrome extends WebChromeClient {
        @Override
        public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
            result.confirm();
            return true;
        }

        @Override
        public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
            result.confirm();
            return true;
        }

        @Override
        public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
            result.confirm(defaultValue == null ? "" : defaultValue);
            return true;
        }

        @Override
        public boolean onJsBeforeUnload(WebView view, String url, String message, JsResult result) {
            result.confirm();
            return true;
        }
    }
}
