package com.apexend.apexpackage;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.text.InputType;
import android.util.Base64;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * MainActivity — Android shell for the APEX PACKAGE dashboard.
 *
 * It shows the dashboard in a WebView, supports ZIP upload through the system
 * file picker and saves downloaded .apx / source-bundle files to Downloads.
 * The server is not bundled: run `apex-package serve` in Termux on the same
 * phone (default http://127.0.0.1:8787/) or point the app at a computer
 * running the server.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "apex";
    private static final String KEY_URL = "server_url";
    private static final String DEFAULT_URL = "http://127.0.0.1:8787/";
    private static final int FILE_CHOOSER_REQUEST = 4101;
    private static final int STORAGE_PERMISSION_REQUEST = 4102;
    private static final int BG = 0xFF05070D;
    private static final int FG = 0xFFF2F6FF;
    private static final int MUTED = 0xFF9AA7BD;
    private static final int FIELD = 0xFF0E1420;
    private static final int ACCENT = 0xFF4C8DFF;

    private SharedPreferences prefs;
    private FrameLayout root;
    private WebView webView;
    private LinearLayout setupView;
    private EditText urlInput;
    private TextView setupMessage;
    private ValueCallback<Uri[]> filePathCallback;
    private byte[] pendingSaveBytes;
    private String pendingSaveName;
    private String bridgeJs = "";
    private String currentUrl = DEFAULT_URL;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        bridgeJs = readAsset("bridge.js");

        Window window = getWindow();
        window.setStatusBarColor(BG);
        window.setNavigationBarColor(BG);

        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                if (Build.VERSION.SDK_INT >= 30) {
                    Insets bars = insets.getInsets(
                            WindowInsets.Type.systemBars()
                                    | WindowInsets.Type.displayCutout()
                                    | WindowInsets.Type.ime());
                    v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                } else {
                    v.setPadding(
                            insets.getSystemWindowInsetLeft(),
                            insets.getSystemWindowInsetTop(),
                            insets.getSystemWindowInsetRight(),
                            insets.getSystemWindowInsetBottom());
                }
                return insets;
            }
        });
        setContentView(root);

        buildWebView();
        buildSetupView();

        currentUrl = prefs.getString(KEY_URL, DEFAULT_URL);
        urlInput.setText(currentUrl);
        setupView.setVisibility(View.GONE);
        webView.setVisibility(View.INVISIBLE);
        webView.loadUrl(currentUrl);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private String readAsset(String name) {
        InputStream in = null;
        try {
            in = getAssets().open(name);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int read;
            while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
            return out.toString("UTF-8");
        } catch (Exception e) {
            return "";
        } finally {
            if (in != null) {
                try { in.close(); } catch (Exception ignored) { /* ignore */ }
            }
        }
    }

    /* ------------------------------------------------------------------ */
    /* WebView                                                             */
    /* ------------------------------------------------------------------ */

    private void buildWebView() {
        webView = new WebView(this);
        webView.setBackgroundColor(BG);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setLoadWithOverviewMode(false);
        settings.setUseWideViewPort(false);
        settings.setSupportZoom(false);

        webView.addJavascriptInterface(new Bridge(), "ApexAndroid");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                try {
                    Intent intent = params.createIntent();
                    startActivityForResult(intent, FILE_CHOOSER_REQUEST);
                    return true;
                } catch (ActivityNotFoundException e) {
                    filePathCallback = null;
                    if (callback != null) callback.onReceiveValue(null);
                    toast("No file picker found on this device");
                    return false;
                }
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUrl(request.getUrl());
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleUrl(Uri.parse(url));
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                setupView.setVisibility(View.GONE);
                webView.setVisibility(View.VISIBLE);
                if (!bridgeJs.isEmpty()) {
                    webView.evaluateJavascript(bridgeJs, null);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request,
                                        WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request != null && request.isForMainFrame()) {
                    String detail = error != null ? String.valueOf(error.getDescription()) : "network error";
                    showSetup("Cannot reach " + currentUrl + "\n" + detail);
                }
            }

            @SuppressWarnings("deprecation")
            @Override
            public void onReceivedError(WebView view, int errorCode, String description,
                                        String failingUrl) {
                super.onReceivedError(view, errorCode, description, failingUrl);
                if (failingUrl != null && failingUrl.equals(currentUrl)) {
                    showSetup("Cannot reach " + currentUrl + "\n" + description);
                }
            }
        });

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimeType, long contentLength) {
                // Blob downloads are handled by bridge.js; this covers plain links.
                if (url == null || !(url.startsWith("http://") || url.startsWith("https://"))) {
                    return;
                }
                try {
                    DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                    request.addRequestHeader("User-Agent", userAgent);
                    request.setNotificationVisibility(
                            DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                    String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
                    request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
                    DownloadManager manager = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
                    manager.enqueue(request);
                    toast("Downloading...");
                } catch (Exception e) {
                    toast("Download failed: " + e.getMessage());
                }
            }
        });

        root.addView(webView);
    }

    private boolean handleUrl(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        if (scheme == null) return false;
        if (scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https")) {
            return false; // keep navigation inside the app
        }
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception ignored) {
            // no handler for this scheme
        }
        return true;
    }

    /* ------------------------------------------------------------------ */
    /* Setup / error screen                                                */
    /* ------------------------------------------------------------------ */

    private void buildSetupView() {
        setupView = new LinearLayout(this);
        setupView.setOrientation(LinearLayout.VERTICAL);
        setupView.setBackgroundColor(BG);
        setupView.setPadding(dp(24), dp(28), dp(24), dp(24));
        setupView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        TextView title = new TextView(this);
        title.setText("APEX PACKAGE");
        title.setTextColor(FG);
        title.setTextSize(26);
        title.setTypeface(null, Typeface.BOLD);
        setupView.addView(title);

        TextView sub = new TextView(this);
        sub.setText("compile \u00b7 package \u00b7 deploy");
        sub.setTextColor(MUTED);
        sub.setTextSize(13);
        setupView.addView(sub, marginTop(dp(2)));

        setupMessage = new TextView(this);
        setupMessage.setTextColor(FG);
        setupMessage.setTextSize(15);
        setupMessage.setLineSpacing(0, 1.15f);
        setupView.addView(setupMessage, marginTop(dp(22)));

        TextView label = new TextView(this);
        label.setText("Server address");
        label.setTextColor(MUTED);
        label.setTextSize(12);
        setupView.addView(label, marginTop(dp(18)));

        urlInput = new EditText(this);
        urlInput.setSingleLine(true);
        urlInput.setText(DEFAULT_URL);
        urlInput.setTextColor(FG);
        urlInput.setHintTextColor(MUTED);
        urlInput.setTextSize(15);
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlInput.setBackgroundColor(FIELD);
        urlInput.setPadding(dp(12), dp(12), dp(12), dp(12));
        setupView.addView(urlInput, marginTop(dp(6)));

        Button connect = new Button(this);
        connect.setText("Connect");
        connect.setAllCaps(false);
        connect.setTextColor(Color.WHITE);
        connect.setTextSize(16);
        connect.setBackgroundColor(ACCENT);
        connect.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                connect(urlInput.getText() != null ? urlInput.getText().toString() : "");
            }
        });
        setupView.addView(connect, marginTop(dp(14)));

        TextView help = new TextView(this);
        help.setText("The app needs the APEX PACKAGE server.\n\n"
                + "On this phone: install Termux, run the installer, then start the "
                + "server with  apex-package serve  and press Connect.\n\n"
                + "On a computer: start the server with  APEX_HOST=0.0.0.0 apex-package serve  "
                + "and enter the computer address, for example  http://192.168.1.20:8787/");
        help.setTextColor(MUTED);
        help.setTextSize(13);
        help.setLineSpacing(0, 1.2f);
        setupView.addView(help, marginTop(dp(20)));

        root.addView(setupView);
    }

    private LinearLayout.LayoutParams marginTop(int top) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = top;
        return lp;
    }

    private void showSetup(String message) {
        setupMessage.setText(message);
        urlInput.setText(currentUrl);
        setupView.setVisibility(View.VISIBLE);
        webView.setVisibility(View.GONE);
    }

    private String normalizeUrl(String raw) {
        String s = raw == null ? "" : raw.trim();
        if (s.isEmpty()) s = DEFAULT_URL;
        if (!s.matches("(?i)^https?://.*")) s = "http://" + s;
        int schemeEnd = s.indexOf("://") + 3;
        if (s.indexOf('/', schemeEnd) < 0) s = s + "/";
        return s;
    }

    private void connect(String raw) {
        currentUrl = normalizeUrl(raw);
        urlInput.setText(currentUrl);
        prefs.edit().putString(KEY_URL, currentUrl).apply();
        setupView.setVisibility(View.GONE);
        webView.setVisibility(View.INVISIBLE);
        webView.loadUrl(currentUrl);
    }

    @Override
    public void onBackPressed() {
        if (webView.getVisibility() == View.VISIBLE && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    /* ------------------------------------------------------------------ */
    /* File upload (ZIP picker)                                            */
    /* ------------------------------------------------------------------ */

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQUEST) {
            if (filePathCallback != null) {
                Uri[] results = null;
                if (resultCode == RESULT_OK && data != null) {
                    results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
                }
                filePathCallback.onReceiveValue(results);
                filePathCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    /* ------------------------------------------------------------------ */
    /* Saving downloads to the public Downloads folder                     */
    /* ------------------------------------------------------------------ */

    private class Bridge {
        @JavascriptInterface
        public void saveFile(final String name, final String base64) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                        saveToDownloads(safeName(name), bytes);
                    } catch (Exception e) {
                        toast("Save failed: " + e.getMessage());
                    }
                }
            });
        }

        @JavascriptInterface
        public void toast(final String message) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    Toast.makeText(MainActivity.this, message, Toast.LENGTH_SHORT).show();
                }
            });
        }
    }

    private String safeName(String name) {
        String s = name == null ? "download.bin" : name;
        int slash = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
        if (slash >= 0) s = s.substring(slash + 1);
        s = s.replaceAll("[^A-Za-z0-9._ ()-]", "_");
        if (s.isEmpty() || s.equals(".") || s.equals("..")) s = "download.bin";
        if (s.length() > 100) s = s.substring(s.length() - 100);
        return s;
    }

    private String mimeFor(String name) {
        String lower = name.toLowerCase();
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".apx")) return "application/octet-stream";
        if (lower.endsWith(".zip")) return "application/zip";
        return "application/octet-stream";
    }

    private void saveToDownloads(final String name, final byte[] bytes) {
        if (Build.VERSION.SDK_INT >= 29) {
            final String mime = mimeFor(name);
            new Thread(new Runnable() {
                @Override
                public void run() {
                    String savedAs = name;
                    try {
                        ContentValues values = new ContentValues();
                        values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                        values.put(MediaStore.Downloads.MIME_TYPE, mime);
                        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                        values.put(MediaStore.Downloads.IS_PENDING, 1);
                        Uri uri = getContentResolver().insert(
                                MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                        if (uri == null) throw new IllegalStateException("MediaStore returned no item");
                        OutputStream out = getContentResolver().openOutputStream(uri);
                        if (out == null) throw new IllegalStateException("Cannot open Downloads");
                        try {
                            out.write(bytes);
                        } finally {
                            out.close();
                        }
                        ContentValues done = new ContentValues();
                        done.put(MediaStore.Downloads.IS_PENDING, 0);
                        getContentResolver().update(uri, done, null, null);
                    } catch (Exception e) {
                        runOnUiThread(new Runnable() {
                            @Override
                            public void run() {
                                toast("Save failed: " + e.getMessage());
                            }
                        });
                        return;
                    }
                    final String shown = savedAs;
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            toast("Saved to Downloads/" + shown);
                        }
                    });
                }
            }).start();
            return;
        }

        // Android 7-9: public Downloads needs the storage permission.
        if (checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                != PackageManager.PERMISSION_GRANTED) {
            pendingSaveBytes = bytes;
            pendingSaveName = name;
            requestPermissions(
                    new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE},
                    STORAGE_PERMISSION_REQUEST);
            return;
        }
        writeLegacy(bytes, name);
    }

    private void writeLegacy(byte[] bytes, String name) {
        try {
            File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("Cannot create Downloads");
            File file = new File(dir, name);
            FileOutputStream out = new FileOutputStream(file);
            try {
                out.write(bytes);
            } finally {
                out.close();
            }
            MediaScannerConnection.scanFile(this, new String[]{file.getAbsolutePath()}, null, null);
            toast("Saved to Downloads/" + name);
        } catch (Exception e) {
            toast("Save failed: " + e.getMessage());
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode == STORAGE_PERMISSION_REQUEST) {
            boolean granted = grantResults.length > 0
                    && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (granted && pendingSaveBytes != null && pendingSaveName != null) {
                writeLegacy(pendingSaveBytes, pendingSaveName);
            } else {
                toast("Storage permission is needed to save to Downloads");
            }
            pendingSaveBytes = null;
            pendingSaveName = null;
        }
    }

    private void toast(String message) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show();
    }
}
