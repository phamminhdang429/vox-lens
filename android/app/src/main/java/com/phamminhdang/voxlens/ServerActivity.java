package com.phamminhdang.voxlens;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.TextView;
import android.widget.Toast;

import java.net.URI;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.Set;

public class ServerActivity extends Activity {

    private static final String DEFAULT_URL = "http://192.168.1.6:8787";
    private static final String PREFS = "voxlens_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final int FILE_CHOOSER_REQUEST = 4102;

    private WebView webView;
    private TextView urlTitle;
    private String serverUrl;
    private boolean hasSavedServer;
    private ValueCallback<Uri[]> filePathCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_server);

        TextView back = findViewById(R.id.serverBack);
        urlTitle = findViewById(R.id.serverUrlTitle);
        TextView reload = findViewById(R.id.serverReload);
        webView = findViewById(R.id.serverWebView);

        back.setOnClickListener(v -> finish());
        urlTitle.setOnClickListener(v -> showServerDialog());
        reload.setOnClickListener(v -> webView.loadUrl(serverUrl));
        setupWebView();

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        serverUrl = prefs.getString(KEY_SERVER_URL, null);
        hasSavedServer = serverUrl != null && !serverUrl.trim().isEmpty();
        if (serverUrl == null || serverUrl.trim().isEmpty()) {
            serverUrl = DEFAULT_URL;
            updateTitle();
            showServerDialog();
        } else {
            updateTitle();
            webView.loadUrl(serverUrl);
        }
    }

    private void setupWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return false;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    showConnectionError();
                }
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                String[] types = params == null ? null : params.getAcceptTypes();
                Set<String> mimeTypes = new LinkedHashSet<>();
                if (types != null) {
                    for (String type : types) {
                        if (type == null) continue;
                        for (String part : type.split(",")) {
                            String mime = part.trim();
                            if (mime.matches("[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+*-]+")) {
                                mimeTypes.add(mime);
                            }
                        }
                    }
                }
                if (mimeTypes.isEmpty()) {
                    intent.setType("image/*");
                } else if (mimeTypes.size() == 1) {
                    intent.setType(mimeTypes.iterator().next());
                } else {
                    intent.setType("*/*");
                    intent.putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes.toArray(new String[0]));
                }
                try {
                    startActivityForResult(Intent.createChooser(intent, getString(R.string.server_title_fallback)),
                            FILE_CHOOSER_REQUEST);
                } catch (Exception e) {
                    filePathCallback = null;
                    callback.onReceiveValue(null);
                }
                return true;
            }
        });
    }

    private void showServerDialog() {
        EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setText(serverUrl == null ? DEFAULT_URL : serverUrl);
        input.setSelection(input.length());
        int pad = (int) (20 * getResources().getDisplayMetrics().density + 0.5f);
        input.setPadding(pad, pad / 2, pad, pad / 2);

        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle(R.string.server_dialog_title)
                .setMessage(R.string.server_dialog_hint)
                .setView(input)
                .setPositiveButton(R.string.server_connect, null)
                .setNegativeButton(R.string.server_cancel, (d, which) -> {
                    if (!hasSavedServer) finish();
                })
                .create();
        dialog.setOnShowListener(d -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String normalized = normalizeUrl(input.getText().toString());
            if (normalized == null) {
                Toast.makeText(this, R.string.server_invalid_url, Toast.LENGTH_SHORT).show();
                return;
            }
            serverUrl = normalized;
            hasSavedServer = true;
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_SERVER_URL, serverUrl).apply();
            updateTitle();
            dialog.dismiss();
            webView.loadUrl(serverUrl);
        }));
        dialog.show();
    }

    private String normalizeUrl(String value) {
        String candidate = value == null ? "" : value.trim();
        if (candidate.isEmpty()) return null;
        if (!candidate.matches("(?i)^https?://.*")) {
            if (candidate.matches("(?i)^[a-z][a-z0-9+.-]*:.*")) return null;
            candidate = "http://" + candidate;
        }
        try {
            URI uri = new URI(candidate);
            String scheme = uri.getScheme();
            if (scheme == null || !(scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https"))
                    || uri.getHost() == null || uri.getHost().isEmpty()) return null;
            return uri.toASCIIString();
        } catch (Exception e) {
            return null;
        }
    }

    private void updateTitle() {
        urlTitle.setText(serverUrl == null ? getString(R.string.server_title_fallback) : serverUrl);
    }

    private void showConnectionError() {
        String safeUrl = serverUrl == null ? "" : serverUrl.replace("&", "&amp;")
                .replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")
                .replace("'", "&#39;");
        String html = "<!doctype html><html><meta charset=\"UTF-8\"><body style=\"background:#0F1420;color:#F2F5FF;font-family:sans-serif;padding:24px\">"
                + "<h2>" + getString(R.string.server_error_title) + "</h2><p>"
                + getString(R.string.server_error_body) + "</p><p>" + safeUrl + "</p></body></html>";
        webView.loadDataWithBaseURL("http://localhost/", html, "text/html", "UTF-8", null);
    }

    @Override
    @SuppressWarnings("deprecation")
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != FILE_CHOOSER_REQUEST || filePathCallback == null) return;
        Uri[] results = null;
        if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                int count = data.getClipData().getItemCount();
                ArrayList<Uri> uris = new ArrayList<>();
                for (int i = 0; i < count; i++) {
                    Uri uri = data.getClipData().getItemAt(i).getUri();
                    if (uri != null) uris.add(uri);
                }
                if (!uris.isEmpty()) results = uris.toArray(new Uri[0]);
            } else if (data.getData() != null) {
                results = new Uri[]{data.getData()};
            }
        }
        filePathCallback.onReceiveValue(results);
        filePathCallback = null;
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) webView.goBack();
        else finish();
    }

    @Override
    protected void onDestroy() {
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
        if (webView != null) {
            webView.stopLoading();
            webView.loadUrl("about:blank");
            webView.setWebChromeClient(null);
            webView.setWebViewClient(null);
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) parent.removeView(webView);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
