package com.spotify.offline;

import android.accounts.Account;
import android.accounts.AccountManager;
import android.app.PendingIntent;
import android.app.PictureInPictureParams;
import android.app.RemoteAction;
import android.content.BroadcastReceiver;
import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.res.AssetFileDescriptor;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.provider.MediaStore;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.net.wifi.WifiManager;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.provider.Settings;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.widget.Toast;
import android.util.Base64;
import android.util.Log;
import android.util.Rational;
import android.view.View;
import android.view.WindowInsets;
import android.view.KeyEvent;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.appcompat.app.AppCompatActivity;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.WebViewAssetLoader;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.DESKeySpec;
import java.util.concurrent.atomic.AtomicBoolean;
import java.net.NetworkInterface;
import java.net.InetAddress;
import java.net.Inet4Address;
import java.util.Enumeration;

public class MainActivity extends AppCompatActivity {

    private static final String TAG = "Musiqora";
    private static final String DES_KEY_STR = "38346591";

    private static MainActivity instance;
    private WebView webView;
    private WebViewAssetLoader assetLoader;
    private OfflineMusicWebViewClient webViewClient;
    private boolean isPlayingMusic = false;
    private String currentTrackTitle = "";
    private String currentTrackArtist = "";
    private String currentTrackCover = "";
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private boolean hasAudioFocus = false;
    private boolean resumeOnFocusGain = false;

    private final AudioManager.OnAudioFocusChangeListener audioFocusChangeListener = new AudioManager.OnAudioFocusChangeListener() {
        @Override
        public void onAudioFocusChange(int focusChange) {
            Log.d(TAG, "onAudioFocusChange: " + focusChange);
            switch (focusChange) {
                case AudioManager.AUDIOFOCUS_LOSS:
                    hasAudioFocus = false;
                    resumeOnFocusGain = false;
                    // Do NOT send PAUSE here; WebView's Chromium audio engine manages AudioFocus
                    // natively.
                    // Forcing PAUSE from Java causes a collision loop that pauses the song
                    // immediately upon playing.
                    break;
                case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
                    if (isPlayingMusic) {
                        resumeOnFocusGain = true;
                    }
                    break;
                case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                    runOnUiThread(() -> {
                        if (webView != null) {
                            webView.evaluateJavascript("window.app?.setAudioVolume?.(0.3);", null);
                        }
                    });
                    break;
                case AudioManager.AUDIOFOCUS_GAIN:
                    hasAudioFocus = true;
                    runOnUiThread(() -> {
                        if (webView != null) {
                            webView.evaluateJavascript("window.app?.setAudioVolume?.(1.0);", null);
                        }
                    });
                    if (resumeOnFocusGain) {
                        resumeOnFocusGain = false;
                        sendPlaybackCommand("PLAY");
                    }
                    break;
            }
        }
    };

    public synchronized boolean requestAudioFocus() {
        if (audioManager == null) {
            audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        }
        if (audioManager == null)
            return false;

        int result;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (audioFocusRequest == null) {
                AudioAttributes playbackAttributes = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build();
                audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                        .setAudioAttributes(playbackAttributes)
                        .setAcceptsDelayedFocusGain(true)
                        .setOnAudioFocusChangeListener(audioFocusChangeListener)
                        .build();
            }
            result = audioManager.requestAudioFocus(audioFocusRequest);
        } else {
            result = audioManager.requestAudioFocus(audioFocusChangeListener, AudioManager.STREAM_MUSIC,
                    AudioManager.AUDIOFOCUS_GAIN);
        }
        hasAudioFocus = (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED);
        return hasAudioFocus;
    }

    public synchronized void abandonAudioFocus() {
        if (audioManager == null || !hasAudioFocus)
            return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
                audioManager.abandonAudioFocusRequest(audioFocusRequest);
            } else {
                audioManager.abandonAudioFocus(audioFocusChangeListener);
            }
        } catch (Exception ignored) {
        }
        hasAudioFocus = false;
        resumeOnFocusGain = false;
    }

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                sendPlaybackCommand("PAUSE");
                runOnUiThread(() -> {
                    if (webView != null) {
                        webView.evaluateJavascript("window.app?.showToast('Headphones disconnected • Audio paused');",
                                null);
                    }
                });
            }
        }
    };

    private final BroadcastReceiver pipActionReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null)
                return;
            String action = intent.getAction();
            if ("ACTION_PIP_PLAY_PAUSE".equals(action)) {
                sendPlaybackCommand("TOGGLE_PLAY");
            } else if ("ACTION_PIP_NEXT".equals(action)) {
                sendPlaybackCommand("NEXT");
            } else if ("ACTION_PIP_PREV".equals(action)) {
                sendPlaybackCommand("PREV");
            }
        }
    };

    public static void sendPlaybackCommand(String cmd) {
        if (instance == null || instance.webView == null) {
            Log.w(TAG, "sendPlaybackCommand: instance is null, reviving Activity for " + cmd);
            try {
                if (DynamicIslandService.getInstance() != null) {
                    Intent launchIntent = new Intent(DynamicIslandService.getInstance(), MainActivity.class);
                    launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                    launchIntent.setAction("ACTION_" + cmd);
                    DynamicIslandService.getInstance().startActivity(launchIntent);
                }
            } catch (Exception e) {
                Log.e(TAG, "Failed to revive activity", e);
            }
            return;
        }
        instance.runOnUiThread(() -> {
            if (instance.webView == null)
                return;
            try {
                // Ensure WebView JS engine is active even when Activity is backgrounded
                instance.webView.resumeTimers();
                instance.webView.onResume();
            } catch (Exception ignored) {
            }

            switch (cmd) {
                case "TOGGLE_PLAY":
                    instance.webView.evaluateJavascript(
                            "(function() {" +
                                    "  try {" +
                                    "    if (window.app && typeof window.app.togglePlayPause === 'function') {" +
                                    "      window.app.togglePlayPause();" +
                                    "      return 'toggled';" +
                                    "    }" +
                                    "    var btn = document.getElementById('btn-ctrl-play-pause');" +
                                    "    if (btn) { btn.click(); return 'clicked'; }" +
                                    "    var a = (window.app && window.app.audio) ? window.app.audio : document.getElementById('global-audio-player');"
                                    +
                                    "    if (a) { if (a.paused) a.play(); else a.pause(); }" +
                                    "  } catch(e) { console.error('TOGGLE_PLAY err', e); }" +
                                    "})();",
                            null);
                    break;

                case "PLAY":
                    instance.webView.evaluateJavascript(
                            "(function() {" +
                                    "  try {" +
                                    "    if (window.app && typeof window.app.playAudio === 'function') {" +
                                    "      window.app.playAudio();" +
                                    "      return 'played';" +
                                    "    } else if (window.app && typeof window.app.play === 'function') {" +
                                    "      window.app.play();" +
                                    "      return 'played';" +
                                    "    }" +
                                    "    var a = (window.app && window.app.audio) ? window.app.audio : document.getElementById('global-audio-player');"
                                    +
                                    "    if (a && a.paused) a.play();" +
                                    "    if (window.app && typeof window.app.updatePlayStateUI === 'function') {" +
                                    "      window.app.updatePlayStateUI(true);" +
                                    "    }" +
                                    "    return 'played';" +
                                    "  } catch(e) { console.error('PLAY err', e); }" +
                                    "})();",
                            null);
                    break;

                case "PAUSE":
                    instance.webView.evaluateJavascript(
                            "(function() {" +
                                    "  try {" +
                                    "    if (window.app && typeof window.app.pauseAudio === 'function') {" +
                                    "      window.app.pauseAudio();" +
                                    "      return 'paused';" +
                                    "    } else if (window.app && typeof window.app.pause === 'function') {" +
                                    "      window.app.pause();" +
                                    "      return 'paused';" +
                                    "    }" +
                                    "    var a = (window.app && window.app.audio) ? window.app.audio : document.getElementById('global-audio-player');"
                                    +
                                    "    if (a && !a.paused) {" +
                                    "      a.pause();" +
                                    "    }" +
                                    "    if (window.app && typeof window.app.updatePlayStateUI === 'function') {" +
                                    "      window.app.updatePlayStateUI(false);" +
                                    "    }" +
                                    "    return 'paused';" +
                                    "  } catch(e) { console.error('PAUSE err', e); }" +
                                    "})();",
                            null);
                    break;

                case "NEXT":
                    instance.webView.evaluateJavascript(
                            "(function() {" +
                                    "  try {" +
                                    "    if (window.app && typeof window.app.playNext === 'function') {" +
                                    "      window.app.playNext(true);" +
                                    "      return 'next_played';" +
                                    "    }" +
                                    "    var btn = document.getElementById('btn-ctrl-next');" +
                                    "    if (btn) { btn.click(); return 'next_clicked'; }" +
                                    "  } catch(e) { console.error('NEXT err', e); }" +
                                    "})();",
                            null);
                    break;

                case "PREV":
                    instance.webView.evaluateJavascript(
                            "(function() {" +
                                    "  try {" +
                                    "    if (window.app && typeof window.app.playPrev === 'function') {" +
                                    "      window.app.playPrev(true);" +
                                    "      return 'prev_played';" +
                                    "    }" +
                                    "    var btn = document.getElementById('btn-ctrl-prev');" +
                                    "    if (btn) { btn.click(); return 'prev_clicked'; }" +
                                    "  } catch(e) { console.error('PREV err', e); }" +
                                    "})();",
                            null);
                    break;

                default:
                    if (cmd.startsWith("SEEK:")) {
                        String sec = cmd.substring("SEEK:".length());
                        instance.webView.evaluateJavascript(
                                "(function() {" +
                                        "  try {" +
                                        "    if (window.app && typeof window.app.seekToTime === 'function') {" +
                                        "      window.app.seekToTime(" + sec + ");" +
                                        "    }" +
                                        "  } catch(e) { console.error('SEEK err', e); }" +
                                        "})();",
                                null);
                    }
                    break;
            }
        });
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        instance = this;
        installCrashRecorder();
        sendPendingCrashReport();

        // 1. Extend UI into display cutout / notch area (left and right of front
        // camera)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }

        // 2. Full Edge-to-Edge: content draws continuously behind status bar,
        // navigation bar, and front camera
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);

        // 3. Make system status bar & navigation bar fully transparent
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            getWindow().setStatusBarContrastEnforced(false);
            getWindow().setNavigationBarContrastEnforced(false);
        }

        // 4. White/light system icons (time, battery, WiFi) over dark liquid UI
        WindowInsetsControllerCompat insetsController = WindowCompat.getInsetsController(getWindow(),
                getWindow().getDecorView());
        if (insetsController != null) {
            insetsController.setAppearanceLightStatusBars(false);
            insetsController.setAppearanceLightNavigationBars(false);
        }

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#070c18"));
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        setContentView(webView);

        // Clean up any stale partial downloads from previous crashes or interrupted
        // connections
        new Thread(() -> {
            try {
                File dir = getOfflineDir();
                if (dir != null && dir.exists()) {
                    File[] files = dir.listFiles((d, name) -> name.endsWith(".downloading") || name.endsWith(".tmp"));
                    if (files != null) {
                        for (File f : files)
                            f.delete();
                    }
                }
            } catch (Exception ignored) {
            }
        }).start();

        // 5. Query exact display cutout and safe-area insets and propagate to CSS
        // variables
        ViewCompat.setOnApplyWindowInsetsListener(getWindow().getDecorView(), (v, windowInsets) -> {
            Insets statusInsets = windowInsets.getInsets(WindowInsetsCompat.Type.statusBars());
            Insets navInsets = windowInsets.getInsets(WindowInsetsCompat.Type.navigationBars());
            Insets cutoutInsets = windowInsets.getInsets(WindowInsetsCompat.Type.displayCutout());

            int topPx = Math.max(statusInsets.top, cutoutInsets.top);
            int bottomPx = Math.max(navInsets.bottom, cutoutInsets.bottom);
            int leftPx = Math.max(navInsets.left, cutoutInsets.left);
            int rightPx = Math.max(navInsets.right, cutoutInsets.right);

            float density = getResources().getDisplayMetrics().density;
            int topDp = Math.max(Math.round(topPx / density), 50);
            int bottomDp = Math.round(bottomPx / density);
            int leftDp = Math.round(leftPx / density);
            int rightDp = Math.round(rightPx / density);

            if (webView != null) {
                String js = String.format("document.documentElement.style.setProperty('--safe-top', '%dpx');" +
                        "document.documentElement.style.setProperty('--safe-bottom', '%dpx');" +
                        "document.documentElement.style.setProperty('--safe-left', '%dpx');" +
                        "document.documentElement.style.setProperty('--safe-right', '%dpx');",
                        topDp, bottomDp, leftDp, rightDp);
                webView.evaluateJavascript(js, null);
            }
            return windowInsets;
        });

        // Bind hardware volume keys to media playback
        setVolumeControlStream(android.media.AudioManager.STREAM_MUSIC);

        // Initialize Background Playback WakeLock and WifiLock
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Musiqora:PlaybackWakeLock");
                wakeLock.setReferenceCounted(false);
            }
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "Musiqora:PlaybackWifiLock");
                wifiLock.setReferenceCounted(false);
            }
        } catch (Exception e) {
            Log.w(TAG, "WakeLock init failed", e);
        }

        // Register noisy receiver (headphone unplug / bluetooth disconnect auto-pause)
        try {
            registerReceiver(noisyReceiver, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
        } catch (Exception ignored) {
        }

        // Register PiP action receiver
        try {
            IntentFilter pipFilter = new IntentFilter();
            pipFilter.addAction("ACTION_PIP_PLAY_PAUSE");
            pipFilter.addAction("ACTION_PIP_NEXT");
            pipFilter.addAction("ACTION_PIP_PREV");
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(pipActionReceiver, pipFilter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(pipActionReceiver, pipFilter);
            }
        } catch (Exception ignored) {
        }

        // Configure WebView for high-performance audio playback & caching
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setTextZoom(100);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }

        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");

        assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                        // Only the app's own bundled page may use the mic/camera.
                        if (isAppOrigin(request.getOrigin())) {
                            // Ask Android for the microphone only now, when voice search is
                            // actually used, instead of on first launch.
                            boolean wantsMic = false;
                            for (String r : request.getResources()) {
                                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) wantsMic = true;
                            }
                            if (wantsMic && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                                    && checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                                if (pendingMicRequest != null) pendingMicRequest.deny();
                                pendingMicRequest = request;
                                requestPermissions(new String[] { android.Manifest.permission.RECORD_AUDIO }, 1002);
                            } else {
                                request.grant(request.getResources());
                            }
                        } else {
                            request.deny();
                        }
                    }
                });
            }
        });
        webViewClient = new OfflineMusicWebViewClient();
        webView.setWebViewClient(webViewClient);

        // Picture-in-Picture is disabled so app cleanly minimizes to background without
        // floating window

        handlePlaybackIntent(getIntent());

        // The microphone permission is requested the first time voice search is used
        // (see onPermissionRequest), not on launch.

        // Clear stale WebView cache across APK updates and load the Spotify Liquid UI
        clearWebCacheAfterUpdate();
        String invite = savedInstanceState == null ? inviteCode(getIntent()) : null;
        webView.loadUrl("https://appassets.androidplatform.net/assets/index.html"
                + (invite != null ? "?room=" + invite : ""));

        // Proactively discover server on local network / Wi-Fi if IP has changed
        startServerDiscovery(false);
        registerNetworkWatcher();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handlePlaybackIntent(intent);
        String invite = inviteCode(intent);
        if (invite != null && webView != null) {
            webView.evaluateJavascript("window.musicRooms && window.musicRooms.showInvitation('" + invite + "')", null);
        }
    }

    /** The room code of a Music Room invite link, or null. Only letters, digits and dashes get through. */
    private static String inviteCode(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction()) || intent.getData() == null
                || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0)
            return null;
        java.util.List<String> path = intent.getData().getPathSegments();
        if (path.size() != 2 || !"r".equals(path.get(0)) || !path.get(1).matches("[A-Za-z0-9-]{3,16}"))
            return null;
        return path.get(1);
    }

    private void handlePlaybackIntent(Intent intent) {
        if (intent == null)
            return;
        String action = intent.getAction();
        if (action != null) {
            if (action.equals("ACTION_TOGGLE_PLAY")
                    || action.equals(MusiqoraAppWidgetProvider.ACTION_WIDGET_PLAY_PAUSE)) {
                sendPlaybackCommand("TOGGLE_PLAY");
            } else if (action.equals("ACTION_PAUSE")) {
                sendPlaybackCommand("PAUSE");
            } else if (action.equals("ACTION_PLAY")) {
                sendPlaybackCommand("PLAY");
            } else if (action.equals("ACTION_NEXT") || action.equals(MusiqoraAppWidgetProvider.ACTION_WIDGET_NEXT)) {
                sendPlaybackCommand("NEXT");
            } else if (action.equals("ACTION_PREV") || action.equals(MusiqoraAppWidgetProvider.ACTION_WIDGET_PREV)) {
                sendPlaybackCommand("PREV");
            }
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null) {
            try {
                webView.resumeTimers();
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        stopKeepAlive();
        if (webView != null) {
            try {
                webView.resumeTimers();
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            try {
                // Without this the old page keeps playing with no buttons that can reach it
                webView.stopLoading();
                if (webView.getParent() instanceof android.view.ViewGroup)
                    ((android.view.ViewGroup) webView.getParent()).removeView(webView);
                webView.destroy();
            } catch (Exception ignored) {
            }
        }
        try {
            unregisterReceiver(noisyReceiver);
        } catch (Exception ignored) {
        }
        unregisterNetworkWatcher();
        stopKeepAlive();
        if (keepAliveExecutor != null)
            keepAliveExecutor.shutdownNow();
        try {
            unregisterReceiver(pipActionReceiver);
        } catch (Exception ignored) {
        }
        try {
            if (wakeLock != null && wakeLock.isHeld())
                wakeLock.release();
            if (wifiLock != null && wifiLock.isHeld())
                wifiLock.release();
        } catch (Exception ignored) {
        }
        abandonAudioFocus();
        if (instance == this)
            instance = null;
        super.onDestroy();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == 1001 && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            executeLocalAudioScan();
        }
        if (requestCode == 1002) {
            notifyMicPermission(grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED);
        }
        if (requestCode == 1002 && pendingMicRequest != null) {
            PermissionRequest pending = pendingMicRequest;
            pendingMicRequest = null;
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                pending.grant(pending.getResources());
            } else {
                pending.deny();
            }
        }
    }

    /**
     * Clears the WebView cache only when a new app version was installed, so the
     * bundled page is fresh after an update while album covers stay cached between
     * launches (clearing on every launch re-downloaded them each time).
     */
    private void clearWebCacheAfterUpdate() {
        long installed;
        try {
            installed = getPackageManager().getPackageInfo(getPackageName(), 0).lastUpdateTime;
        } catch (Exception e) {
            installed = -1;
        }
        android.content.SharedPreferences prefs = getSharedPreferences("musiqora_prefs", Context.MODE_PRIVATE);
        if (installed < 0 || prefs.getLong("web_cache_cleared_for", 0) != installed) {
            webView.clearCache(true);
            prefs.edit().putLong("web_cache_cleared_for", installed).apply();
        }
    }

    private void notifyMicPermission(boolean granted) {
        if (webView == null) return;
        webView.evaluateJavascript("window.onMicPermissionResult && window.onMicPermissionResult(" + granted + ")", null);
    }

    private static final int REQUEST_CODE_PICK_ACCOUNT = 2002;
    /** Voice-search mic request from the page, waiting for the Android permission answer. */
    private PermissionRequest pendingMicRequest;

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQUEST_CODE_PICK_ACCOUNT) {
            if (resultCode == RESULT_OK && data != null) {
                String accountName = data.getStringExtra(AccountManager.KEY_ACCOUNT_NAME);
                if (accountName == null && data.getExtras() != null) {
                    accountName = data.getExtras().getString("authAccount");
                }
                if (accountName != null && !accountName.trim().isEmpty()) {
                    final String chosenEmail = accountName.trim().toLowerCase();
                    Log.d(TAG, "Google account selected from Android picker: " + chosenEmail);
                    runOnUiThread(() -> {
                        if (webView != null) {
                            String safe = JSONObject.quote(chosenEmail);
                            webView.evaluateJavascript(
                                    "if (window.onGoogleAccountSelected) { window.onGoogleAccountSelected(" + safe
                                            + "); }",
                                    null);
                        }
                    });
                    return;
                }
            }
            Log.d(TAG, "Google account picker dismissed without selection (resultCode=" + resultCode + ")");
            runOnUiThread(() -> {
                if (webView != null) {
                    webView.evaluateJavascript(
                            "if (window.onGoogleAccountPickerCancelled) { window.onGoogleAccountPickerCancelled(); }",
                            null);
                }
            });
        }
    }

    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        // Clean minimize to background; do not enter PiP or floating window
    }

    @Override
    public void onBackPressed() {
        if (webView != null) {
            webView.evaluateJavascript(
                    "(function() { return (window.app && typeof window.app.handleBackButton === 'function') ? window.app.handleBackButton() : false; })()",
                    value -> {
                        boolean handled = "true".equalsIgnoreCase(value) || Boolean.parseBoolean(value);
                        if (handled) {
                            return; // Modals, sheets, or back to Home consumed the event
                        }
                        runOnUiThread(() -> {
                            if (isPlayingMusic || (currentTrackTitle != null && !currentTrackTitle.isEmpty())) {
                                moveTaskToBack(true);
                            } else {
                                MainActivity.super.onBackPressed();
                            }
                        });
                    });
        } else {
            if (isPlayingMusic || (currentTrackTitle != null && !currentTrackTitle.isEmpty())) {
                moveTaskToBack(true);
            } else {
                super.onBackPressed();
            }
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Wake the cloud server now, so it is ready by the time the user taps something.
        startKeepAlive();
        try {
            Intent intent = new Intent(this, DynamicIslandService.class);
            intent.setAction("ACTION_HIDE");
            startService(intent);
        } catch (Exception ignored) {
        }
    }

    public void enterDynamicIsland() {
        // Launch Dynamic Island Service (Android 13+ Media Notification & background
        // audio)
        try {
            Intent islandIntent = new Intent(this, DynamicIslandService.class);
            islandIntent.putExtra("IS_PLAYING", isPlayingMusic);
            islandIntent.putExtra("TITLE", currentTrackTitle);
            islandIntent.putExtra("ARTIST", currentTrackArtist);
            islandIntent.putExtra("COVER_URL", currentTrackCover);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(islandIntent);
            } else {
                startService(islandIntent);
            }
        } catch (Exception e) {
            Log.e(TAG, "Error starting DynamicIslandService", e);
        }
    }

    public void ensureBatteryOptimizationsIgnored() {
        // Disabled: Never auto-open system battery details or battery saver settings to
        // avoid interrupting playback
    }

    private List<RemoteAction> buildPipActions(boolean playing) {
        List<RemoteAction> actions = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // 1. Prev Action
            Intent prevIntent = new Intent("ACTION_PIP_PREV").setPackage(getPackageName());
            PendingIntent prevPi = PendingIntent.getBroadcast(this, 201, prevIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Icon prevIcon = Icon.createWithResource(this, android.R.drawable.ic_media_previous);
            actions.add(new RemoteAction(prevIcon, "Previous", "Previous", prevPi));

            // 2. Play / Pause Action
            Intent playIntent = new Intent("ACTION_PIP_PLAY_PAUSE").setPackage(getPackageName());
            PendingIntent playPi = PendingIntent.getBroadcast(this, 202, playIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            int iconRes = playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play;
            Icon playIcon = Icon.createWithResource(this, iconRes);
            actions.add(new RemoteAction(playIcon, playing ? "Pause" : "Play", playing ? "Pause" : "Play", playPi));

            // 3. Next Action
            Intent nextIntent = new Intent("ACTION_PIP_NEXT").setPackage(getPackageName());
            PendingIntent nextPi = PendingIntent.getBroadcast(this, 203, nextIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Icon nextIcon = Icon.createWithResource(this, android.R.drawable.ic_media_next);
            actions.add(new RemoteAction(nextIcon, "Next", "Next", nextPi));
        }
        return actions;
    }

    public void enterDynamicIslandPiP() {
        // Picture-in-Picture mode disabled to prevent floating window while minimizing
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript("window.setDynamicIslandMode(" + isInPictureInPictureMode + ");", null);
            }
        });
    }

    // ================= CRASH REPORTING =================
    // A crash can't be sent while the app is dying, so its stack trace is saved to a file
    // and sent to the server (POST /api/client-errors) on the next launch.

    private static final String CRASH_FILE = "last_crash.txt";

    private void installCrashRecorder() {
        final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
        final File crashFile = new File(getFilesDir(), CRASH_FILE);
        Thread.setDefaultUncaughtExceptionHandler((thread, error) -> {
            try (FileOutputStream out = new FileOutputStream(crashFile)) {
                java.io.StringWriter trace = new java.io.StringWriter();
                error.printStackTrace(new java.io.PrintWriter(trace));
                String text = "thread=" + thread.getName() + "\n" + trace;
                out.write(text.substring(0, Math.min(text.length(), 6000)).getBytes(StandardCharsets.UTF_8));
            } catch (Exception ignored) {
            }
            if (previous != null)
                previous.uncaughtException(thread, error); // let Android show its normal crash handling
        });
    }

    private void sendPendingCrashReport() {
        final File crashFile = new File(getFilesDir(), CRASH_FILE);
        if (!crashFile.exists())
            return;
        new Thread(() -> {
            try {
                byte[] raw = new byte[(int) Math.min(crashFile.length(), 8000)];
                try (FileInputStream in = new FileInputStream(crashFile)) {
                    int read = in.read(raw);
                    if (read < 0)
                        read = 0;
                    raw = java.util.Arrays.copyOf(raw, read);
                }
                String trace = new String(raw, StandardCharsets.UTF_8);
                String firstLine = trace.split("\n", 3).length > 1 ? trace.split("\n", 3)[1] : trace;
                JSONObject body = new JSONObject();
                body.put("platform", "android");
                body.put("kind", "native-crash");
                body.put("message", firstLine.length() > 500 ? firstLine.substring(0, 500) : firstLine);
                body.put("stack", trace);
                try {
                    body.put("app_version", getPackageManager().getPackageInfo(getPackageName(), 0).versionName);
                } catch (Exception ignored) {
                }

                HttpURLConnection conn = (HttpURLConnection) new URL(getServerUrl() + "/api/client-errors").openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(CLOUD_CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(CLOUD_READ_TIMEOUT_MS); // the server may be waking up
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(body.toString().getBytes(StandardCharsets.UTF_8));
                }
                int code = conn.getResponseCode();
                conn.disconnect();
                if (code < 500)
                    crashFile.delete(); // delivered (or rejected for good); otherwise retry next launch
            } catch (Exception e) {
                Log.w(TAG, "Crash report not sent yet: " + e.getMessage());
            }
        }, "Musiqora-Crash-Report").start();
    }

    // ================= SERVER CONFIGURATION & AUTO-DISCOVERY =================

    public static final String DEFAULT_SERVER_URL = "http://192.168.29.78:8080";
    public static final String CLOUD_SERVER_URL = "https://musiqora-backend.onrender.com";
    private final AtomicBoolean isDiscoveringServer = new AtomicBoolean(false);

    // Render's free plan puts the server to sleep after ~15 idle minutes, and the first request
    // then waits 30-60s while it wakes. Timeouts for the cloud server must allow for that.
    private static final int CLOUD_CONNECT_TIMEOUT_MS = 15000;
    private static final int CLOUD_READ_TIMEOUT_MS = 60000;
    private static final int LAN_CONNECT_TIMEOUT_MS = 2000;
    private static final int LAN_READ_TIMEOUT_MS = 20000;
    // A ping every 10 minutes while the app is on screen stops the server falling asleep under the user.
    private static final long KEEP_ALIVE_INTERVAL_MINUTES = 10;
    private static final long SERVER_FRESH_MS = 15 * 60 * 1000;

    private volatile boolean serverReachable = false;
    private volatile long serverLastOkAt = 0;
    private ScheduledExecutorService keepAliveExecutor;
    private ScheduledFuture<?> keepAliveTask;
    private ConnectivityManager.NetworkCallback networkCallback;
    private final Handler connectivityHandler = new Handler(Looper.getMainLooper());

    /** True for a server on the local network (home PC), false for the cloud server. */
    public static boolean isLanUrl(String base) {
        try {
            String host = Uri.parse(base).getHost();
            if (host == null)
                return false;
            return host.endsWith(".local") || host.equals("localhost") || host.startsWith("127.")
                    || host.startsWith("192.168.") || host.startsWith("10.")
                    || host.matches("^172\\.(1[6-9]|2\\d|3[01])\\..*");
        } catch (Exception e) {
            return false;
        }
    }

    void markServerReachable(boolean ok) {
        boolean was = serverReachable;
        serverReachable = ok;
        if (ok)
            serverLastOkAt = System.currentTimeMillis();
        if (was != ok)
            notifyServerStatus(ok ? "online" : "unreachable");
    }

    boolean isServerRecentlyReachable() {
        return serverReachable && System.currentTimeMillis() - serverLastOkAt < SERVER_FRESH_MS;
    }

    /** Tells the web app: "waking" (cloud server starting), "online" or "unreachable". */
    void notifyServerStatus(final String status) {
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript(
                        "if(window.onServerStatus)window.onServerStatus('" + status + "');", null);
            }
        });
    }

    boolean isOnWifi() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            Network network = cm.getActiveNetwork();
            NetworkCapabilities caps = network != null ? cm.getNetworkCapabilities(network) : null;
            return caps != null && (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                    || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET));
        } catch (Exception e) {
            return true; // unknown: allow the local network scan as before
        }
    }

    /** Pings the current server, waiting long enough for a sleeping cloud server to wake. */
    private void pingServerOnce() {
        String base = getServerUrl();
        boolean lan = isLanUrl(base);
        final AtomicBoolean done = new AtomicBoolean(false);
        if (!lan && !serverReachable) {
            // Only mention waking if the answer is slow; a warm server replies in well under a second.
            connectivityHandler.postDelayed(() -> {
                if (!done.get())
                    notifyServerStatus("waking");
            }, 4000);
        }
        boolean ok = testServerCandidate(base, lan ? 2500 : CLOUD_READ_TIMEOUT_MS);
        if (!ok && lan && testServerCandidate(CLOUD_SERVER_URL, CLOUD_READ_TIMEOUT_MS)) {
            onServerDiscovered(CLOUD_SERVER_URL, false);
            ok = true;
        }
        done.set(true);
        markServerReachable(ok);
        if (!ok)
            startServerDiscovery(false);
    }

    private synchronized void startKeepAlive() {
        if (keepAliveExecutor == null || keepAliveExecutor.isShutdown())
            keepAliveExecutor = Executors.newSingleThreadScheduledExecutor();
        if (keepAliveTask != null && !keepAliveTask.isDone())
            return;
        keepAliveTask = keepAliveExecutor.scheduleWithFixedDelay(() -> {
            try {
                pingServerOnce();
            } catch (Exception e) {
                Log.w(TAG, "Server ping failed: " + e.getMessage());
            }
        }, 0, KEEP_ALIVE_INTERVAL_MINUTES, TimeUnit.MINUTES);
    }

    private synchronized void stopKeepAlive() {
        if (keepAliveTask != null) {
            keepAliveTask.cancel(false);
            keepAliveTask = null;
        }
    }

    private volatile long lastKickAt = 0;

    /** kickServerPing at most every 30 seconds (it is called from every search). */
    void kickServerPingThrottled() {
        long now = System.currentTimeMillis();
        if (now - lastKickAt < 30000)
            return;
        lastKickAt = now;
        kickServerPing();
    }

    /** Pings now without changing the keep-alive schedule (after a network change or failed search). */
    synchronized void kickServerPing() {
        if (keepAliveExecutor == null || keepAliveExecutor.isShutdown())
            keepAliveExecutor = Executors.newSingleThreadScheduledExecutor();
        keepAliveExecutor.execute(() -> {
            try {
                pingServerOnce();
            } catch (Exception ignored) {
            }
        });
    }

    /** Re-checks the server when the phone switches between Wi-Fi and mobile data. */
    private void registerNetworkWatcher() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    connectivityHandler.removeCallbacksAndMessages("network-change");
                    // Wait a moment: a new network often needs a second before traffic flows.
                    connectivityHandler.postAtTime(() -> {
                        startServerDiscovery(false);
                        kickServerPing();
                    }, "network-change", android.os.SystemClock.uptimeMillis() + 1500);
                }

                @Override
                public void onLost(Network network) {
                    serverReachable = false; // quietly: the next ping reports the new state
                }
            };
            cm.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception e) {
            Log.w(TAG, "Network watcher unavailable: " + e.getMessage());
        }
    }

    private void unregisterNetworkWatcher() {
        try {
            if (networkCallback != null) {
                ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                cm.unregisterNetworkCallback(networkCallback);
                networkCallback = null;
            }
        } catch (Exception ignored) {
        }
    }

    public void setServerUrl(String url) {
        if (url != null) {
            String clean = url.trim().replaceAll("/+$", "");
            getSharedPreferences("musiqora_prefs", Context.MODE_PRIVATE)
                    .edit()
                    .putString("server_url", clean)
                    .apply();
            Log.i(TAG, "Musiqora server URL updated to: " + clean);
        }
    }

    public String getServerUrl() {
        String saved = getSharedPreferences("musiqora_prefs", Context.MODE_PRIVATE)
                .getString("server_url", null);
        if (saved != null && !saved.trim().isEmpty()) {
            return saved.trim();
        }
        return CLOUD_SERVER_URL;
    }

    public static boolean testServerCandidate(String candidateUrl, int timeoutMs) {
        if (candidateUrl == null || candidateUrl.trim().isEmpty())
            return false;
        HttpURLConnection conn = null;
        try {
            String clean = candidateUrl.trim().replaceAll("/+$", "");
            URL url = new URL(clean + "/api/ping");
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setRequestMethod("GET");
            conn.setInstanceFollowRedirects(false);
            int code = conn.getResponseCode();
            if (code == 200) {
                InputStream in = conn.getInputStream();
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                byte[] buf = new byte[256];
                int read;
                while ((read = in.read(buf)) != -1) {
                    baos.write(buf, 0, read);
                }
                in.close();
                String resp = baos.toString("UTF-8");
                return resp.contains("musiqora");
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {
                }
            }
        }
        return false;
    }

    public String getLocalWifiIpAddress() {
        try {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                int ipInt = wm.getConnectionInfo().getIpAddress();
                if (ipInt != 0) {
                    return (ipInt & 0xFF) + "." +
                            ((ipInt >> 8) & 0xFF) + "." +
                            ((ipInt >> 16) & 0xFF) + "." +
                            ((ipInt >> 24) & 0xFF);
                }
            }
        } catch (Exception ignored) {
        }

        try {
            Enumeration<NetworkInterface> en = NetworkInterface.getNetworkInterfaces();
            while (en.hasMoreElements()) {
                NetworkInterface intf = en.nextElement();
                if (intf.isLoopback() || !intf.isUp())
                    continue;
                Enumeration<InetAddress> enumIp = intf.getInetAddresses();
                while (enumIp.hasMoreElements()) {
                    InetAddress addr = enumIp.nextElement();
                    if (!addr.isLoopbackAddress() && addr instanceof Inet4Address) {
                        return addr.getHostAddress();
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    public void startServerDiscovery(final boolean notifyIfFound) {
        if (isDiscoveringServer.getAndSet(true)) {
            return;
        }

        new Thread(() -> {
            try {
                // Tier 1: Saved server URL
                String saved = getServerUrl();
                if (testServerCandidate(saved, isLanUrl(saved) ? 1500 : 8000)) {
                    Log.i(TAG, "Server discovery: Current URL reachable: " + saved);
                    markServerReachable(true);
                    isDiscoveringServer.set(false);
                    return;
                }

                // Tier 2: mDNS & Standard default
                String[] directCandidates = new String[] {
                        "http://musiqora.local:8080",
                        DEFAULT_SERVER_URL
                };
                for (String cand : directCandidates) {
                    if (!cand.equals(saved) && testServerCandidate(cand, 1200)) {
                        onServerDiscovered(cand, notifyIfFound);
                        isDiscoveringServer.set(false);
                        return;
                    }
                }

                // Tier 2b: Check Cloud Tunnel immediately before slow 254-IP LAN sweep
                if (!CLOUD_SERVER_URL.equals(saved) && testServerCandidate(CLOUD_SERVER_URL, 8000)) {
                    onServerDiscovered(CLOUD_SERVER_URL, notifyIfFound);
                    isDiscoveringServer.set(false);
                    return;
                }

                // Tier 3: Subnet Sweeper
                // Scan the local network only on Wi-Fi: on mobile data there is no home PC to find,
                // and scanning the carrier's network just wastes battery and data.
                String myIp = isOnWifi() ? getLocalWifiIpAddress() : null;
                if (myIp != null && myIp.contains(".")) {
                    int lastDot = myIp.lastIndexOf('.');
                    String subnetPrefix = myIp.substring(0, lastDot + 1);
                    int myHostNum = -1;
                    try {
                        myHostNum = Integer.parseInt(myIp.substring(lastDot + 1));
                    } catch (Exception ignored) {
                    }

                    List<String> ipList = new ArrayList<>();
                    // Prioritize standard Mac/PC developer IPs and gateway
                    if (!ipList.contains(subnetPrefix + "78"))
                        ipList.add(subnetPrefix + "78");
                    if (!ipList.contains(subnetPrefix + "89"))
                        ipList.add(subnetPrefix + "89");
                    if (!ipList.contains(subnetPrefix + "1"))
                        ipList.add(subnetPrefix + "1");
                    if (!ipList.contains(subnetPrefix + "2"))
                        ipList.add(subnetPrefix + "2");
                    if (!ipList.contains(subnetPrefix + "100"))
                        ipList.add(subnetPrefix + "100");
                    if (!ipList.contains(subnetPrefix + "101"))
                        ipList.add(subnetPrefix + "101");

                    for (int i = 1; i < 255; i++) {
                        if (i != myHostNum) {
                            String target = subnetPrefix + i;
                            if (!ipList.contains(target)) {
                                ipList.add(target);
                            }
                        }
                    }

                    ExecutorService pool = Executors.newFixedThreadPool(24);
                    final AtomicBoolean found = new AtomicBoolean(false);

                    for (final String ip : ipList) {
                        if (found.get())
                            break;
                        pool.execute(() -> {
                            if (found.get())
                                return;
                            String testUrl = "http://" + ip + ":8080";
                            if (testServerCandidate(testUrl, 600)) {
                                if (found.compareAndSet(false, true)) {
                                    pool.shutdownNow();
                                    onServerDiscovered(testUrl, notifyIfFound);
                                }
                            }
                        });
                    }

                    pool.shutdown();
                    try {
                        pool.awaitTermination(3, TimeUnit.SECONDS);
                    } catch (InterruptedException ignored) {
                    }
                    if (!found.get()) {
                        if (testServerCandidate(CLOUD_SERVER_URL, 8000)) {
                            onServerDiscovered(CLOUD_SERVER_URL, notifyIfFound);
                        }
                    }
                } else {
                    // Cellular / mobile data / outside network
                    if (testServerCandidate(CLOUD_SERVER_URL, 8000)) {
                        onServerDiscovered(CLOUD_SERVER_URL, notifyIfFound);
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "Server discovery error: " + e.getMessage());
            } finally {
                isDiscoveringServer.set(false);
            }
        }, "Musiqora-Server-Discovery").start();
    }

    private void onServerDiscovered(final String discoveredUrl, final boolean notify) {
        Log.i(TAG, "Musiqora server discovered at: " + discoveredUrl);
        setServerUrl(discoveredUrl);
        markServerReachable(true);
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript(
                        "if(window.onServerUrlDiscovered)window.onServerUrlDiscovered('" + discoveredUrl + "');", null);
            }
            if (notify) {
                Toast.makeText(MainActivity.this, "Connected to server: " + discoveredUrl, Toast.LENGTH_SHORT).show();
            }
        });
    }

    public JSONObject resolveSaavnSong(String rawTitle, String rawArtist) {
        if (webViewClient != null) {
            return webViewClient.resolveSaavnSongAccurate(rawTitle, rawArtist, 0, "", null, null);
        }
        return null;
    }

    // ================= OFFLINE STORAGE MANAGER =================

    private File getOfflineDir() {
        File dir = new File(getFilesDir(), "offline_songs");
        if (!dir.exists())
            dir.mkdirs();
        return dir;
    }

    private File getOfflineCatalogFile() {
        return new File(getOfflineDir(), "catalog.json");
    }

    private synchronized JSONArray loadOfflineCatalog() {
        File file = getOfflineCatalogFile();
        if (!file.exists())
            return new JSONArray();
        try (InputStream is = new FileInputStream(file);
                ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int len;
            while ((len = is.read(buf)) != -1)
                bos.write(buf, 0, len);
            return new JSONArray(bos.toString("UTF-8"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    /** One step, so two downloads finishing together cannot drop each other's song. */
    private synchronized void addToOfflineCatalog(JSONObject track) throws JSONException {
        String id = track.optString("id");
        JSONArray updated = new JSONArray();
        JSONArray catalog = loadOfflineCatalog();
        for (int i = 0; i < catalog.length(); i++) {
            JSONObject o = catalog.getJSONObject(i);
            if (!id.equals(o.optString("id")))
                updated.put(o);
        }
        updated.put(track);
        saveOfflineCatalog(updated);
    }

    private synchronized void saveOfflineCatalog(JSONArray arr) {
        File file = getOfflineCatalogFile();
        try (FileOutputStream fos = new FileOutputStream(file)) {
            fos.write(arr.toString(2).getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            Log.e(TAG, "Failed to save offline catalog", e);
        }
    }

    // ================= JIOSAAVN CIPHER & HELPERS =================

    public static String cleanHtml(String s) {
        if (s == null)
            return "";
        return s.replace("&quot;", "\"")
                .replace("&#039;", "'")
                .replace("&amp;", "&")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .trim();
    }

    public static String fixCoverUrl(String url) {
        if (url == null)
            return "";
        return url.replace("150x150", "500x500")
                .replace("50x50", "500x500")
                .replace(".webp", ".jpg");
    }

    public static String decryptSaavnUrl(String enc) {
        if (enc == null || enc.trim().isEmpty())
            return "";
        try {
            DESKeySpec keySpec = new DESKeySpec(DES_KEY_STR.getBytes(StandardCharsets.UTF_8));
            SecretKeyFactory keyFactory = SecretKeyFactory.getInstance("DES");
            SecretKey key = keyFactory.generateSecret(keySpec);

            Cipher cipher = Cipher.getInstance("DES/ECB/PKCS5Padding");
            cipher.init(Cipher.DECRYPT_MODE, key);

            byte[] encBytes = Base64.decode(enc.trim(), Base64.DEFAULT);
            byte[] decBytes = cipher.doFinal(encBytes);
            String url = new String(decBytes, StandardCharsets.UTF_8);
            return url.replace("_96.mp4", "_320.mp4").replace("_160.mp4", "_320.mp4");
        } catch (Exception e) {
            Log.e(TAG, "DES decryption failed for: " + enc, e);
            return "";
        }
    }

    private static String executeHttpGet(String urlStr, int timeoutMs) {
        return executeHttpGet(urlStr,
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                timeoutMs);
    }

    private static String executeHttpGet(String urlStr, String userAgent, int timeoutMs) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setRequestProperty("User-Agent", userAgent != null && !userAgent.isEmpty() ? userAgent
                    : "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36");
            conn.setRequestProperty("Accept", "application/json, text/plain, */*");
            conn.setRequestProperty("Accept-Language", "en-US,en;q=0.9");
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setInstanceFollowRedirects(true);

            int status = conn.getResponseCode();
            if (status == HttpURLConnection.HTTP_MOVED_TEMP || status == HttpURLConnection.HTTP_MOVED_PERM
                    || status == 307 || status == 308) {
                String redirectUrl = conn.getHeaderField("Location");
                if (redirectUrl != null && !redirectUrl.isEmpty()) {
                    conn.disconnect();
                    return executeHttpGet(redirectUrl, timeoutMs);
                }
            }

            if (status == 200) {
                InputStream rawStream = conn.getInputStream();
                InputStream is = rawStream;
                if ("gzip".equalsIgnoreCase(conn.getContentEncoding())) {
                    is = new java.util.zip.GZIPInputStream(rawStream);
                }
                try (ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
                    byte[] buf = new byte[8192];
                    int len;
                    while ((len = is.read(buf)) != -1) {
                        bos.write(buf, 0, len);
                    }
                    return bos.toString("UTF-8");
                } finally {
                    is.close();
                }
            } else {
                Log.w(TAG, "HTTP " + status + " for " + urlStr);
            }
        } catch (Exception e) {
            Log.e(TAG, "HTTP GET failed: " + urlStr, e);
        } finally {
            if (conn != null)
                conn.disconnect();
        }
        return null;
    }

    private static JSONObject formatSaavnSongJson(JSONObject item) {
        try {
            JSONObject more = item.optJSONObject("more_info");
            if (more == null)
                more = new JSONObject();

            String enc = more.optString("encrypted_media_url", item.optString("encrypted_media_url", ""));
            String streamUrl = decryptSaavnUrl(enc);
            if (streamUrl.isEmpty()) {
                String prev = more.optString("media_preview_url", item.optString("media_preview_url", ""));
                if (!prev.isEmpty()) {
                    streamUrl = prev.replace("preview.saavncdn.com", "aac.saavncdn.com").replace("_96_p.mp4",
                            "_320.mp4");
                }
            }

            String artistName = item.optString("singers",
                    item.optString("primary_artists", item.optString("subtitle", "Unknown Artist")));
            JSONObject artistMap = more.optJSONObject("artistMap");
            if (artistMap != null) {
                JSONArray primary = artistMap.optJSONArray("primary_artists");
                if (primary != null && primary.length() > 0) {
                    StringBuilder sb = new StringBuilder();
                    for (int k = 0; k < primary.length(); k++) {
                        String name = primary.getJSONObject(k).optString("name");
                        if (!name.isEmpty()) {
                            if (sb.length() > 0)
                                sb.append(", ");
                            sb.append(name);
                        }
                    }
                    if (sb.length() > 0)
                        artistName = sb.toString();
                }
            }

            int dur = 0;
            try {
                String dStr = more.optString("duration", item.optString("duration", "0"));
                dur = Integer.parseInt(dStr);
            } catch (Exception ignored) {
            }
            int m = dur / 60;
            int s = dur % 60;
            String durStr = String.format("%d:%02d", m, s);

            String rawTitle = item.optString("title", item.optString("song", "Unknown Title"));
            String rawId = item.optString("id", String.valueOf(Math.abs(rawTitle.hashCode())));

            JSONObject song = new JSONObject();
            song.put("id", "saavn_" + rawId);
            song.put("raw_id", rawId);
            song.put("title", cleanHtml(rawTitle));
            song.put("artist", cleanHtml(artistName));
            song.put("album", cleanHtml(more.optString("album", item.optString("album", ""))));
            song.put("duration", durStr);
            song.put("duration_seconds", dur);
            song.put("cover_url", fixCoverUrl(item.optString("image", "")));
            song.put("stream_url", streamUrl);
            song.put("source", "jiosaavn");
            song.put("badge", "Studio 320k");
            song.put("year", item.optString("year", ""));
            song.put("has_lyrics", "true".equals(more.optString("has_lyrics")));
            song.put("has_320kbps", "true".equals(more.optString("320kbps")));
            return song;
        } catch (Exception e) {
            return null;
        }
    }

    // ================= JAVASCRIPT BRIDGE =================

    public class AndroidBridge {

        @JavascriptInterface
        public boolean isAndroid() {
            return true;
        }

        @JavascriptInterface
        public String getDeviceId() {
            try {
                String id = android.provider.Settings.Secure.getString(getContentResolver(),
                        android.provider.Settings.Secure.ANDROID_ID);
                return id != null ? id : "";
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public String getDeviceModel() {
            return android.os.Build.MANUFACTURER + " " + android.os.Build.MODEL;
        }

        @JavascriptInterface
        public String getDeviceGoogleAccounts() {
            try {
                AccountManager am = AccountManager.get(MainActivity.this);
                Account[] accounts = am.getAccountsByType("com.google");
                JSONArray list = new JSONArray();
                if (accounts != null) {
                    for (Account a : accounts) {
                        if (a != null && a.name != null && !a.name.isEmpty()) {
                            list.put(a.name);
                        }
                    }
                }
                return list.toString();
            } catch (Exception e) {
                Log.w(TAG, "getDeviceGoogleAccounts exception: " + e.getMessage());
                return "[]";
            }
        }

        @JavascriptInterface
        public boolean pickGoogleAccount() {
            runOnUiThread(() -> {
                try {
                    Intent intent;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        intent = AccountManager.newChooseAccountIntent(
                                null,
                                null,
                                new String[] { "com.google" },
                                null,
                                null,
                                null,
                                null);
                    } else {
                        intent = AccountManager.newChooseAccountIntent(
                                null,
                                null,
                                new String[] { "com.google" },
                                true,
                                null,
                                null,
                                null,
                                null);
                    }
                    startActivityForResult(intent, REQUEST_CODE_PICK_ACCOUNT);
                } catch (Exception e) {
                    Log.e(TAG, "pickGoogleAccount error: " + e.getMessage(), e);
                    if (webView != null) {
                        webView.evaluateJavascript(
                                "if (window.onGoogleAccountPickerFailed) { window.onGoogleAccountPickerFailed("
                                        + JSONObject.quote(e.getMessage() != null ? e.getMessage()
                                                : "Failed to open account picker")
                                        + "); }",
                                null);
                    }
                }
            });
            return true;
        }

        @JavascriptInterface
        public String getDeviceIp() {
            try {
                for (java.util.Enumeration<java.net.NetworkInterface> en = java.net.NetworkInterface
                        .getNetworkInterfaces(); en.hasMoreElements();) {
                    java.net.NetworkInterface intf = en.nextElement();
                    for (java.util.Enumeration<java.net.InetAddress> enumIpAddr = intf.getInetAddresses(); enumIpAddr
                            .hasMoreElements();) {
                        java.net.InetAddress inetAddress = enumIpAddr.nextElement();
                        if (!inetAddress.isLoopbackAddress() && inetAddress instanceof java.net.Inet4Address) {
                            String host = inetAddress.getHostAddress();
                            if (host != null && !host.isEmpty())
                                return host;
                        }
                    }
                }
            } catch (Exception ignored) {
            }
            return "10.227.161.59";
        }

        @JavascriptInterface
        public void updatePlaybackState(boolean playing, String title, String artist, String coverUrl) {
            isPlayingMusic = playing;
            currentTrackTitle = title;
            currentTrackArtist = artist;
            currentTrackCover = coverUrl;

            // Background CPU/WiFi Locks for uninterrupted playback
            try {
                if (playing) {
                    if (wakeLock != null && !wakeLock.isHeld())
                        wakeLock.acquire(12 * 60 * 60 * 1000L);
                    if (wifiLock != null && !wifiLock.isHeld())
                        wifiLock.acquire();
                } else {
                    new Handler(Looper.getMainLooper()).postDelayed(() -> {
                        if (!isPlayingMusic) {
                            try {
                                if (wakeLock != null && wakeLock.isHeld())
                                    wakeLock.release();
                                if (wifiLock != null && wifiLock.isHeld())
                                    wifiLock.release();
                            } catch (Exception ignored) {
                            }
                        }
                    }, 5000);
                }
            } catch (Exception ignored) {
            }

            // 1. Update Home Screen Widget
            try {
                MusiqoraAppWidgetProvider.updateAllWidgets(MainActivity.this, title, artist, coverUrl, playing);
            } catch (Exception e) {
                Log.e(TAG, "Error updating widget", e);
            }

            // 3. Update Dynamic Island Service (Floating Island + Android 13+ Notification)
            if (playing || (title != null && !title.isEmpty())) {
                try {
                    Intent islandIntent = new Intent(MainActivity.this, DynamicIslandService.class);
                    islandIntent.putExtra("IS_PLAYING", playing);
                    islandIntent.putExtra("TITLE", title);
                    islandIntent.putExtra("ARTIST", artist);
                    islandIntent.putExtra("COVER_URL", coverUrl);
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        startForegroundService(islandIntent);
                    } else {
                        startService(islandIntent);
                    }
                } catch (Exception e) {
                    Log.e(TAG, "Error syncing DynamicIslandService", e);
                }
            }
        }

        private Handler nativeSleepTimerHandler = new Handler(Looper.getMainLooper());
        private Runnable nativeSleepTimerRunnable = null;

        @JavascriptInterface
        public void setNativeSleepTimer(long minutes) {
            runOnUiThread(() -> {
                if (nativeSleepTimerRunnable != null) {
                    nativeSleepTimerHandler.removeCallbacks(nativeSleepTimerRunnable);
                    nativeSleepTimerRunnable = null;
                }
                if (minutes > 0) {
                    long delayMs = minutes * 60 * 1000L;
                    nativeSleepTimerRunnable = () -> {
                        sendPlaybackCommand("PAUSE");
                        try {
                            DynamicIslandService service = DynamicIslandService.getInstance();
                            if (service != null) {
                                service.handlePlaybackAction("ACTION_PAUSE");
                            } else {
                                Intent intent = new Intent(MainActivity.this, DynamicIslandService.class);
                                intent.setAction("ACTION_PAUSE");
                                startService(intent);
                            }
                        } catch (Exception ignored) {
                        }
                    };
                    nativeSleepTimerHandler.postDelayed(nativeSleepTimerRunnable, delayMs);
                }
            });
        }

        @JavascriptInterface
        public void updatePlaybackProgress(double currentSec, double totalSec, boolean playing) {
            try {
                long posMs = (long) (currentSec * 1000);
                long durMs = (long) (totalSec * 1000);
                DynamicIslandService s = DynamicIslandService.getInstance();
                if (s != null) {
                    s.updateProgressDirect(posMs, durMs, playing);
                } else if (playing) {
                    Intent islandIntent = new Intent(MainActivity.this, DynamicIslandService.class);
                    islandIntent.setAction(DynamicIslandService.ACTION_UPDATE_PROGRESS);
                    islandIntent.putExtra("POSITION_MS", posMs);
                    islandIntent.putExtra("DURATION_MS", durMs);
                    islandIntent.putExtra("IS_PLAYING", playing);
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        startForegroundService(islandIntent);
                    } else {
                        startService(islandIntent);
                    }
                }
            } catch (Exception e) {
                Log.e(TAG, "Error updating playback progress in DynamicIslandService", e);
            }
        }

        @JavascriptInterface
        public void requestBatteryExemption() {
            runOnUiThread(() -> ensureBatteryOptimizationsIgnored());
        }

        @JavascriptInterface
        public boolean isBatteryOptimized() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                return pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName());
            }
            return false;
        }

        @JavascriptInterface
        public void saveBackupJson(String jsonContent, String filename) {
            try {
                File dlDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                if (!dlDir.exists())
                    dlDir.mkdirs();
                File target = new File(dlDir, filename);
                try (FileOutputStream fos = new FileOutputStream(target)) {
                    fos.write(jsonContent != null ? jsonContent.getBytes(StandardCharsets.UTF_8) : new byte[0]);
                    fos.flush();
                }
                runOnUiThread(() -> Toast
                        .makeText(MainActivity.this, "Saved backup to Downloads/" + filename, Toast.LENGTH_LONG)
                        .show());
            } catch (Exception e) {
                Log.e(TAG, "Error saving backup json", e);
            }
        }

        @JavascriptInterface
        public boolean hasMicPermission() {
            return Build.VERSION.SDK_INT < Build.VERSION_CODES.M
                    || checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        }

        /** Asks for the microphone; the answer goes to window.onMicPermissionResult(granted). */
        @JavascriptInterface
        public void requestMicPermission() {
            runOnUiThread(() -> {
                if (hasMicPermission()) {
                    notifyMicPermission(true);
                } else {
                    requestPermissions(new String[] { android.Manifest.permission.RECORD_AUDIO }, 1002);
                }
            });
        }

        /** Shares ready-made text (playlist links, Wrapped) through the Android share sheet. */
        @JavascriptInterface
        public void shareText(String subject, String text) {
            runOnUiThread(() -> {
                try {
                    Intent sendIntent = new Intent(Intent.ACTION_SEND);
                    sendIntent.putExtra(Intent.EXTRA_SUBJECT, subject);
                    sendIntent.putExtra(Intent.EXTRA_TEXT, text);
                    sendIntent.setType("text/plain");
                    startActivity(Intent.createChooser(sendIntent, "Share via Musiqora"));
                } catch (Exception e) {
                    Log.e(TAG, "Share error", e);
                }
            });
        }

        @JavascriptInterface
        public void shareTrack(String title, String artist, String url) {
            runOnUiThread(() -> {
                try {
                    Intent sendIntent = new Intent();
                    sendIntent.setAction(Intent.ACTION_SEND);
                    sendIntent.putExtra(Intent.EXTRA_TEXT,
                            "Listen to \"" + title + "\" by " + artist + " on Musiqora!\n" + url);
                    sendIntent.setType("text/plain");
                    Intent shareIntent = Intent.createChooser(sendIntent, "Share Song via Musiqora");
                    startActivity(shareIntent);
                } catch (Exception e) {
                    Log.e(TAG, "Share error", e);
                }
            });
        }

        // ================= PERMANENT APP DATA STORAGE =================
        @JavascriptInterface
        public boolean saveAppData(String key, String jsonData) {
            if (key == null || key.isEmpty())
                return false;
            try {
                String safeKey = key.replaceAll("[^a-zA-Z0-9_-]", "_");
                File f = new File(getFilesDir(), "user_data_" + safeKey + ".json");
                File tmp = new File(getFilesDir(), "user_data_" + safeKey + ".tmp");
                try (FileOutputStream fos = new FileOutputStream(tmp)) {
                    fos.write(jsonData != null ? jsonData.getBytes(StandardCharsets.UTF_8) : new byte[0]);
                    fos.flush();
                }
                if (tmp.exists()) {
                    if (f.exists())
                        f.delete();
                    tmp.renameTo(f);
                }
                return true;
            } catch (Exception e) {
                Log.e(TAG, "saveAppData error for " + key, e);
                return false;
            }
        }

        @JavascriptInterface
        public String getAppData(String key) {
            if (key == null || key.isEmpty())
                return "";
            try {
                String safeKey = key.replaceAll("[^a-zA-Z0-9_-]", "_");
                File f = new File(getFilesDir(), "user_data_" + safeKey + ".json");
                if (!f.exists())
                    return "";
                try (FileInputStream fis = new FileInputStream(f);
                        ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
                    byte[] buf = new byte[8192];
                    int len;
                    while ((len = fis.read(buf)) != -1) {
                        baos.write(buf, 0, len);
                    }
                    return baos.toString("UTF-8");
                }
            } catch (Exception e) {
                Log.e(TAG, "getAppData error for " + key, e);
                return "";
            }
        }

        @JavascriptInterface
        public void triggerPiP() {
            runOnUiThread(() -> {
                enterDynamicIsland();
            });
        }

        @JavascriptInterface
        public void enterDynamicIslandMode() {
            runOnUiThread(() -> {
                enterDynamicIsland();
                moveTaskToBack(true);
            });
        }

        @JavascriptInterface
        public void minimizeToIsland() {
            runOnUiThread(() -> {
                enterDynamicIsland();
                moveTaskToBack(true);
            });
        }

        @JavascriptInterface
        public boolean canDrawOverlays() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                return Settings.canDrawOverlays(MainActivity.this);
            }
            return true;
        }

        @JavascriptInterface
        public void requestOverlayPermission() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                try {
                    Intent intent = new Intent(
                            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                            Uri.parse("package:" + getPackageName()));
                    startActivity(intent);
                } catch (Exception e) {
                    Log.e(TAG, "Cannot open overlay settings", e);
                }
            }
        }

        @JavascriptInterface
        public void expandApp() {
            runOnUiThread(() -> {
                Intent intent = new Intent(MainActivity.this, MainActivity.class);
                intent.setFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
                startActivity(intent);
            });
        }

        @JavascriptInterface
        public boolean isNetworkConnected() {
            try {
                ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                NetworkInfo net = cm.getActiveNetworkInfo();
                return net != null && net.isConnected();
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public String getOfflineCatalog() {
            return loadOfflineCatalog().toString();
        }

        @JavascriptInterface
        public void downloadTrack(String trackJson) {
            new Thread(() -> {
                try {
                    JSONObject obj = new JSONObject(trackJson);
                    String id = obj.optString("id");
                    String streamUrl = obj.optString("stream_url");
                    String coverUrl = obj.optString("cover_url");
                    String title = obj.optString("title");
                    String artist = obj.optString("artist");

                    if (id.isEmpty()) {
                        postToast("Invalid track data");
                        return;
                    }

                    if (streamUrl.isEmpty() && (!title.isEmpty() || !artist.isEmpty())) {
                        try {
                            JSONObject resolved = MainActivity.this.resolveSaavnSong(title, artist);
                            if (resolved != null && resolved.has("stream_url")) {
                                streamUrl = resolved.getString("stream_url");
                                obj.put("stream_url", streamUrl);
                                if (coverUrl.isEmpty() && resolved.has("cover_url")) {
                                    coverUrl = resolved.getString("cover_url");
                                    obj.put("cover_url", coverUrl);
                                }
                            }
                        } catch (Exception ignored) {
                        }

                        if (streamUrl.isEmpty()) {
                            try {
                                String server = getServerUrl();
                                streamUrl = server + "/api/resolve/audio?title=" + URLEncoder.encode(title, "UTF-8")
                                        + "&artist=" + URLEncoder.encode(artist, "UTF-8") + "&redirect=true";
                                obj.put("stream_url", streamUrl);
                            } catch (Exception ignored) {
                            }
                        }
                    }

                    if (streamUrl.isEmpty()) {
                        postToast("Invalid download URL");
                        return;
                    }

                    File audioFile = new File(getOfflineDir(), id + ".mp4");
                    File coverFile = new File(getOfflineDir(), id + ".jpg");

                    // Download Audio
                    downloadFile(streamUrl, audioFile);

                    // Download Cover
                    if (!coverUrl.isEmpty()) {
                        downloadCover(coverUrl, coverFile);
                    }

                    // Save to Catalog
                    obj.put("is_offline", true);
                    obj.put("offline_stream_url", "/api/offline/stream/" + id);
                    obj.put("offline_cover_url", "/api/offline/cover/" + id);

                    addToOfflineCatalog(obj);

                    runOnUiThread(() -> {
                        webView.evaluateJavascript("window.app?.onTrackDownloadSuccess('" + id + "');", null);
                    });
                } catch (Exception e) {
                    Log.e(TAG, "Download error", e);
                    postToast("Download failed");
                }
            }).start();
        }

        @JavascriptInterface
        public void deleteTrack(String trackId) {
            new Thread(() -> {
                try {
                    File audioFile = new File(getOfflineDir(), trackId + ".mp4");
                    File coverFile = new File(getOfflineDir(), trackId + ".jpg");
                    if (audioFile.exists())
                        audioFile.delete();
                    if (coverFile.exists())
                        coverFile.delete();

                    JSONArray catalog = loadOfflineCatalog();
                    JSONArray newCatalog = new JSONArray();
                    for (int i = 0; i < catalog.length(); i++) {
                        JSONObject o = catalog.getJSONObject(i);
                        if (!trackId.equals(o.optString("id"))) {
                            newCatalog.put(o);
                        }
                    }
                    saveOfflineCatalog(newCatalog);

                    runOnUiThread(() -> {
                        webView.evaluateJavascript("window.app?.onTrackDeleted('" + trackId + "');", null);
                    });
                } catch (Exception e) {
                    Log.e(TAG, "Delete error", e);
                }
            }).start();
        }

        @JavascriptInterface
        public void clearAllDownloads() {
            new Thread(() -> {
                try {
                    File dir = getOfflineDir();
                    File[] files = dir.listFiles();
                    if (files != null) {
                        for (File f : files)
                            f.delete();
                    }
                    saveOfflineCatalog(new JSONArray());

                    runOnUiThread(() -> {
                        webView.evaluateJavascript("window.app?.onAllDownloadsCleared();", null);
                    });
                } catch (Exception e) {
                    Log.e(TAG, "Clear all error", e);
                }
            }).start();
        }

        @JavascriptInterface
        public void downloadPlaylist(String tracksJson) {
            new Thread(() -> {
                try {
                    JSONArray arr = new JSONArray(tracksJson);
                    int total = arr.length();
                    if (total == 0)
                        return;

                    postToast("Downloading " + total + " songs in background...");

                    int completed = 0;
                    int failed = 0;
                    for (int i = 0; i < total; i++) {
                        JSONObject track = arr.getJSONObject(i);
                        boolean saved = false;
                        String id = track.optString("id");
                        String streamUrl = track.optString("stream_url");
                        String coverUrl = track.optString("cover_url");
                        String title = track.optString("title");
                        String artist = track.optString("artist");

                        if (!id.isEmpty()) {
                            if (streamUrl.isEmpty() && (!title.isEmpty() || !artist.isEmpty())) {
                                try {
                                    JSONObject resolved = MainActivity.this.resolveSaavnSong(title, artist);
                                    if (resolved != null && resolved.has("stream_url")) {
                                        streamUrl = resolved.getString("stream_url");
                                        track.put("stream_url", streamUrl);
                                        if (coverUrl.isEmpty() && resolved.has("cover_url")) {
                                            coverUrl = resolved.getString("cover_url");
                                            track.put("cover_url", coverUrl);
                                        }
                                    }
                                } catch (Exception ignored) {
                                }

                                if (streamUrl.isEmpty()) {
                                    try {
                                        String server = getServerUrl();
                                        streamUrl = server + "/api/resolve/audio?title="
                                                + URLEncoder.encode(title, "UTF-8") + "&artist="
                                                + URLEncoder.encode(artist, "UTF-8") + "&redirect=true";
                                        track.put("stream_url", streamUrl);
                                    } catch (Exception ignored) {
                                    }
                                }
                            }

                            if (!streamUrl.isEmpty()) {
                                File audioFile = new File(getOfflineDir(), id + ".mp4");
                                File coverFile = new File(getOfflineDir(), id + ".jpg");

                                try {
                                    if (!audioFile.exists()) {
                                        downloadFile(streamUrl, audioFile);
                                    }
                                    if (!coverUrl.isEmpty() && !coverFile.exists()) {
                                        downloadCover(coverUrl, coverFile);
                                    }

                                    track.put("is_offline", true);
                                    track.put("offline_stream_url", "/api/offline/stream/" + id);
                                    track.put("offline_cover_url", "/api/offline/cover/" + id);

                                    addToOfflineCatalog(track);
                                    saved = true;
                                } catch (Exception ex) {
                                    Log.e(TAG, "Failed downloading track " + id, ex);
                                }
                            }
                        }

                        completed++;
                        if (!saved)
                            failed++;
                        final boolean ok = saved;
                        final int cur = completed;
                        final String tId = id;
                        final String tTitle = track.optString("title", "");
                        runOnUiThread(() -> {
                            webView.evaluateJavascript("window.app?.onPlaylistDownloadProgress(" + cur + ", " + total
                                    + ", " + JSONObject.quote(tId) + ", " + JSONObject.quote(tTitle) + ", " + ok + ");", null);
                        });
                    }

                    final int finalCompleted = completed;
                    final int finalFailed = failed;
                    runOnUiThread(() -> {
                        webView.evaluateJavascript("window.app?.onPlaylistDownloadComplete(" + finalCompleted + ", " + finalFailed + ");",
                                null);
                    });
                } catch (Exception e) {
                    Log.e(TAG, "Error downloading playlist", e);
                    postToast("Playlist download failed");
                }
            }).start();
        }

        @JavascriptInterface
        public String getStorageInfo() {
            try {
                File dir = getOfflineDir();
                File[] files = dir.listFiles();
                long totalBytes = 0;
                long audioBytes = 0;
                long artBytes = 0;

                JSONArray tracksArray = new JSONArray();
                JSONArray catalog = loadOfflineCatalog();
                Map<String, JSONObject> catalogMap = new HashMap<>();
                for (int i = 0; i < catalog.length(); i++) {
                    JSONObject obj = catalog.getJSONObject(i);
                    catalogMap.put(obj.optString("id"), obj);
                }

                if (files != null) {
                    for (File f : files) {
                        long len = f.length();
                        totalBytes += len;
                        if (f.getName().endsWith(".mp4")) {
                            audioBytes += len;
                            String trackId = f.getName().substring(0, f.getName().length() - 4);
                            JSONObject trackObj = catalogMap.get(trackId);
                            JSONObject item = new JSONObject();
                            item.put("id", trackId);
                            item.put("title",
                                    trackObj != null ? trackObj.optString("title", "Unknown Title") : "Offline Track");
                            item.put("artist",
                                    trackObj != null ? trackObj.optString("artist", "Offline") : "Local Storage");
                            item.put("cover_url", trackObj != null ? trackObj.optString("cover_url", "") : "");
                            item.put("size_bytes", len);
                            item.put("size_mb",
                                    String.format(java.util.Locale.US, "%.1f MB", (double) len / (1024 * 1024)));
                            item.put("has_320kbps", trackObj != null && trackObj.optBoolean("has_320kbps", true));
                            tracksArray.put(item);
                        } else if (f.getName().endsWith(".jpg")) {
                            artBytes += len;
                        }
                    }
                }

                JSONObject res = new JSONObject();
                res.put("total_bytes", totalBytes);
                res.put("audio_bytes", audioBytes);
                res.put("art_bytes", artBytes);
                res.put("formatted_mb",
                        String.format(java.util.Locale.US, "%.1f MB", (double) totalBytes / (1024 * 1024)));
                res.put("track_count", tracksArray.length());
                res.put("tracks", tracksArray);
                return res.toString();
            } catch (Exception e) {
                Log.e(TAG, "Error generating storage info", e);
                return "{\"total_bytes\":0,\"audio_bytes\":0,\"art_bytes\":0,\"formatted_mb\":\"0 MB\",\"track_count\":0,\"tracks\":[]}";
            }
        }

        @JavascriptInterface
        public void scanLocalAudio() {
            runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    if (checkSelfPermission(
                            android.Manifest.permission.READ_MEDIA_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                        requestPermissions(new String[] { android.Manifest.permission.READ_MEDIA_AUDIO }, 1001);
                        return;
                    }
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    if (checkSelfPermission(
                            android.Manifest.permission.READ_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                        requestPermissions(new String[] { android.Manifest.permission.READ_EXTERNAL_STORAGE }, 1001);
                        return;
                    }
                }
                executeLocalAudioScan();
            });
        }

        @JavascriptInterface
        public long getOfflineStorageBytes() {
            File dir = getOfflineDir();
            File[] files = dir.listFiles();
            long total = 0;
            if (files != null) {
                for (File f : files)
                    total += f.length();
            }
            return total;
        }

        @JavascriptInterface
        public void hapticFeedback(int milliseconds) {
            try {
                Vibrator v = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
                if (v != null && v.hasVibrator()) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        v.vibrate(VibrationEffect.createOneShot(Math.max(10, milliseconds),
                                VibrationEffect.DEFAULT_AMPLITUDE));
                    } else {
                        v.vibrate(Math.max(10, milliseconds));
                    }
                }
            } catch (Exception ignored) {
            }
        }

        @JavascriptInterface
        public void setServerUrl(String url) {
            MainActivity.this.setServerUrl(url);
        }

        @JavascriptInterface
        public String getServerUrl() {
            return MainActivity.this.getServerUrl();
        }

        @JavascriptInterface
        public void discoverServer() {
            MainActivity.this.startServerDiscovery(true);
        }

        @JavascriptInterface
        public String getDeviceWifiIp() {
            String ip = MainActivity.this.getLocalWifiIpAddress();
            return ip != null ? ip : "";
        }

        public String resolveAbsoluteUrl(String urlStr) {
            if (urlStr == null || urlStr.trim().isEmpty())
                return "";
            String s = urlStr.trim();
            if (s.startsWith("http://") || s.startsWith("https://") || s.startsWith("data:")
                    || s.startsWith("file://")) {
                return s;
            }
            String base = getServerUrl();
            if (base == null || base.trim().isEmpty()) {
                base = DEFAULT_SERVER_URL;
            }
            base = base.replaceAll("/+$", "");
            if (!s.startsWith("/")) {
                s = "/" + s;
            }
            return base + s;
        }

        private void saveDataUriToFile(String dataUri, File destFile) throws IOException {
            try {
                int commaIdx = dataUri.indexOf(',');
                if (commaIdx == -1)
                    throw new IOException("Invalid data URI");
                String meta = dataUri.substring(0, commaIdx);
                String data = dataUri.substring(commaIdx + 1);
                byte[] bytes;
                if (meta.contains(";base64")) {
                    bytes = Base64.decode(data, Base64.DEFAULT);
                } else {
                    bytes = URLDecoder.decode(data, "UTF-8").getBytes(StandardCharsets.UTF_8);
                }
                File tmp = new File(destFile.getParentFile(), destFile.getName() + ".downloading");
                try (FileOutputStream fos = new FileOutputStream(tmp)) {
                    fos.write(bytes);
                    fos.flush();
                }
                if (tmp.exists() && tmp.length() > 0) {
                    if (destFile.exists())
                        destFile.delete();
                    tmp.renameTo(destFile);
                }
            } catch (Exception e) {
                throw new IOException("Failed saving data URI: " + e.getMessage(), e);
            }
        }

        private void postToast(String msg) {
            runOnUiThread(() -> {
                webView.evaluateJavascript("window.app?.showToast('" + msg + "');", null);
            });
        }

        private boolean isValidAudioFile(File file) {
            if (file == null || !file.exists() || file.length() < 32768) {
                return false;
            }
            try (FileInputStream fis = new FileInputStream(file)) {
                byte[] header = new byte[12];
                int read = fis.read(header);
                if (read < 12)
                    return false;

                // Check ID3 tag for MP3
                if (header[0] == 'I' && header[1] == 'D' && header[2] == '3')
                    return true;
                // Check raw MP3 sync word (0xFF 0xFB, 0xFF 0xF3, 0xFF 0xF2, 0xFF 0xE0)
                if ((header[0] & 0xFF) == 0xFF && (header[1] & 0xE0) == 0xE0)
                    return true;
                // Check MP4/M4A/AAC: bytes 4-7 are 'ftyp'
                if (header[4] == 'f' && header[5] == 't' && header[6] == 'y' && header[7] == 'p')
                    return true;
                // Check Ogg container
                if (header[0] == 'O' && header[1] == 'g' && header[2] == 'g' && header[3] == 'S')
                    return true;
                // Check FLAC container
                if (header[0] == 'f' && header[1] == 'L' && header[2] == 'a' && header[3] == 'C')
                    return true;
                // Check WebM container (0x1A 0x45 0xDF 0xA3)
                if ((header[0] & 0xFF) == 0x1A && (header[1] & 0xFF) == 0x45 && (header[2] & 0xFF) == 0xDF
                        && (header[3] & 0xFF) == 0xA3)
                    return true;

                // Explicitly reject HTML/XML/JSON error responses
                String headStr = new String(header, 0, Math.min(read, 8), StandardCharsets.US_ASCII).toLowerCase();
                if (headStr.contains("<") || headStr.contains("{") || headStr.contains("http")) {
                    return false;
                }
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        private boolean isValidImageFile(File file) {
            if (file == null || !file.exists() || file.length() < 128) {
                return false;
            }
            try (FileInputStream fis = new FileInputStream(file)) {
                byte[] header = new byte[8];
                int read = fis.read(header);
                if (read < 4)
                    return false;
                // JPEG
                if ((header[0] & 0xFF) == 0xFF && (header[1] & 0xFF) == 0xD8)
                    return true;
                // PNG
                if ((header[0] & 0xFF) == 0x89 && header[1] == 'P' && header[2] == 'N' && header[3] == 'G')
                    return true;
                // WebP (RIFF)
                if (header[0] == 'R' && header[1] == 'I' && header[2] == 'F' && header[3] == 'F')
                    return true;
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        /** A missing cover must not lose the song itself. */
        private void downloadCover(String coverUrl, File coverFile) {
            try {
                downloadFile(coverUrl, coverFile);
            } catch (Exception e) {
                Log.w(TAG, "Cover not saved", e);
            }
        }

        private void downloadFile(String urlStr, File destFile) throws IOException {
            if (urlStr == null || urlStr.trim().isEmpty()) {
                throw new IOException("Empty download URL");
            }

            if (urlStr.startsWith("data:")) {
                saveDataUriToFile(urlStr, destFile);
                return;
            }

            String currentUrl = resolveAbsoluteUrl(urlStr);
            File tmp = new File(destFile.getParentFile(), destFile.getName() + ".downloading");
            PowerManager.WakeLock dlWakeLock = null;
            try {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    dlWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Musiqora:DownloadWakeLock");
                    dlWakeLock.acquire(10 * 60 * 1000L);
                }
            } catch (Exception ignored) {
            }

            try {
                int redirects = 0;
                HttpURLConnection conn = null;
                while (redirects < 5) {
                    URL url = new URL(currentUrl);
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setRequestProperty("User-Agent",
                            "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36");
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(20000);
                    conn.setInstanceFollowRedirects(false);

                    int status = conn.getResponseCode();
                    if (status == HttpURLConnection.HTTP_MOVED_PERM || status == HttpURLConnection.HTTP_MOVED_TEMP
                            || status == 307 || status == 308) {
                        String loc = conn.getHeaderField("Location");
                        conn.disconnect();
                        if (loc != null && !loc.trim().isEmpty()) {
                            currentUrl = resolveAbsoluteUrl(loc.trim());
                            redirects++;
                            continue;
                        }
                    }

                    if (status >= 400) {
                        conn.disconnect();
                        throw new IOException("HTTP error " + status + " fetching " + currentUrl);
                    }
                    break;
                }

                if (conn == null)
                    throw new IOException("Failed to connect to " + currentUrl);

                long expectedLength = conn.getContentLengthLong();
                try (InputStream is = conn.getInputStream();
                        OutputStream os = new FileOutputStream(tmp)) {
                    byte[] buf = new byte[32768];
                    int len;
                    while ((len = is.read(buf)) != -1) {
                        os.write(buf, 0, len);
                    }
                    os.flush();
                } finally {
                    conn.disconnect();
                }

                if (!tmp.exists()) {
                    throw new IOException("Download failed: temp file not created");
                }

                if (expectedLength > 0 && tmp.length() != expectedLength) {
                    tmp.delete();
                    throw new IOException(
                            "Download truncated: expected " + expectedLength + " bytes but got " + tmp.length());
                }

                String destName = destFile.getName().toLowerCase();
                boolean isAudio = destName.endsWith(".mp4") || destName.endsWith(".mp3") || destName.endsWith(".m4a")
                        || destName.endsWith(".webm") || destName.endsWith(".aac");
                boolean isImage = destName.endsWith(".jpg") || destName.endsWith(".jpeg") || destName.endsWith(".png")
                        || destName.endsWith(".webp");

                if (isAudio && !isValidAudioFile(tmp)) {
                    tmp.delete();
                    throw new IOException("Invalid audio stream: corrupted or received non-audio error payload");
                }

                if (isImage && !isValidImageFile(tmp)) {
                    tmp.delete();
                    throw new IOException("Invalid image payload: corrupted or error response");
                }

                if (destFile.exists())
                    destFile.delete();
                if (!tmp.renameTo(destFile)) {
                    throw new IOException("Failed to finalize download file");
                }
            } finally {
                if (dlWakeLock != null && dlWakeLock.isHeld()) {
                    try {
                        dlWakeLock.release();
                    } catch (Exception ignored) {
                    }
                }
            }
        }
    }

    public void executeLocalAudioScan() {
        new Thread(() -> {
            JSONArray list = new JSONArray();
            Uri uri = MediaStore.Audio.Media.EXTERNAL_CONTENT_URI;
            String selection = MediaStore.Audio.Media.IS_MUSIC + " != 0";
            String sortOrder = MediaStore.Audio.Media.TITLE + " ASC";

            String[] projection = new String[] {
                    MediaStore.Audio.Media._ID,
                    MediaStore.Audio.Media.TITLE,
                    MediaStore.Audio.Media.ARTIST,
                    MediaStore.Audio.Media.ALBUM,
                    MediaStore.Audio.Media.DURATION,
                    MediaStore.Audio.Media.DATA,
                    MediaStore.Audio.Media.SIZE,
                    MediaStore.Audio.Media.ALBUM_ID
            };

            try (Cursor cursor = getContentResolver().query(uri, projection, selection, null, sortOrder)) {
                if (cursor != null) {
                    int idCol = cursor.getColumnIndex(MediaStore.Audio.Media._ID);
                    int titleCol = cursor.getColumnIndex(MediaStore.Audio.Media.TITLE);
                    int artistCol = cursor.getColumnIndex(MediaStore.Audio.Media.ARTIST);
                    int albumCol = cursor.getColumnIndex(MediaStore.Audio.Media.ALBUM);
                    int durCol = cursor.getColumnIndex(MediaStore.Audio.Media.DURATION);
                    int dataCol = cursor.getColumnIndex(MediaStore.Audio.Media.DATA);
                    int sizeCol = cursor.getColumnIndex(MediaStore.Audio.Media.SIZE);
                    int albumIdCol = cursor.getColumnIndex(MediaStore.Audio.Media.ALBUM_ID);

                    while (cursor.moveToNext()) {
                        long id = cursor.getLong(idCol);
                        String title = cursor.getString(titleCol);
                        String artist = cursor.getString(artistCol);
                        String album = cursor.getString(albumCol);
                        long durMs = cursor.getLong(durCol);
                        String path = cursor.getString(dataCol);
                        long size = cursor.getLong(sizeCol);
                        long albumId = albumIdCol != -1 ? cursor.getLong(albumIdCol) : 0;

                        if (durMs < 10000)
                            continue; // Skip short clips/chimes

                        JSONObject song = new JSONObject();
                        song.put("id", "local_" + id);
                        song.put("title", title != null ? cleanHtml(title) : "Unknown Title");
                        song.put("artist",
                                (artist != null && !artist.equals("<unknown>")) ? cleanHtml(artist) : "Device Audio");
                        song.put("album",
                                (album != null && !album.equals("<unknown>")) ? cleanHtml(album) : "Local Storage");
                        song.put("duration", formatDurationMs(durMs));
                        song.put("duration_seconds", (int) Math.round((double) durMs / 1000.0));
                        song.put("stream_url", "/api/local/stream/" + id);
                        song.put("cover_url", "/api/local/cover/" + albumId);
                        song.put("is_local", true);
                        song.put("file_path", path != null ? path : "");
                        song.put("size_bytes", size);
                        song.put("has_320kbps", true);
                        list.put(song);
                    }
                }
            } catch (Exception e) {
                Log.e(TAG, "Local audio scan error", e);
            }

            runOnUiThread(() -> {
                String js = "window.app?.onLocalAudioScanned(" + JSONObject.quote(list.toString()) + ");";
                webView.evaluateJavascript(js, null);
            });
        }).start();
    }

    private String formatDurationMs(long ms) {
        long s = Math.round((double) ms / 1000.0);
        long m = s / 60;
        long remS = s % 60;
        return m + ":" + (remS < 10 ? "0" : "") + remS;
    }

    private void applyCutoutInsetsToWebView() {
        if (webView == null)
            return;
        runOnUiThread(() -> {
            try {
                int topPx = 0, bottomPx = 0, leftPx = 0, rightPx = 0;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    WindowInsets insets = getWindow().getDecorView().getRootWindowInsets();
                    if (insets != null) {
                        topPx = insets.getSystemWindowInsetTop();
                        bottomPx = insets.getSystemWindowInsetBottom();
                        leftPx = insets.getSystemWindowInsetLeft();
                        rightPx = insets.getSystemWindowInsetRight();

                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                            android.view.DisplayCutout cutout = insets.getDisplayCutout();
                            if (cutout != null) {
                                topPx = Math.max(topPx, cutout.getSafeInsetTop());
                                bottomPx = Math.max(bottomPx, cutout.getSafeInsetBottom());
                                leftPx = Math.max(leftPx, cutout.getSafeInsetLeft());
                                rightPx = Math.max(rightPx, cutout.getSafeInsetRight());
                            }
                        }
                    }
                }
                float density = getResources().getDisplayMetrics().density;
                int topDp = Math.round(topPx / density);
                int bottomDp = Math.round(bottomPx / density);
                int leftDp = Math.round(leftPx / density);
                int rightDp = Math.round(rightPx / density);

                String js = String.format("document.documentElement.style.setProperty('--safe-top', '%dpx');" +
                        "document.documentElement.style.setProperty('--safe-bottom', '%dpx');" +
                        "document.documentElement.style.setProperty('--safe-left', '%dpx');" +
                        "document.documentElement.style.setProperty('--safe-right', '%dpx');",
                        topDp, bottomDp, leftDp, rightDp);
                webView.evaluateJavascript(js, null);
            } catch (Exception ignored) {
            }
        });
    }

    // ================= WEBVIEW CLIENT & REQUEST INTERCEPTOR =================

    private static final String APP_ORIGIN_HOST = "appassets.androidplatform.net";

    /** True for the app's own bundled pages, the only pages trusted with AndroidBridge. */
    private static boolean isAppOrigin(Uri uri) {
        return uri != null
                && "https".equalsIgnoreCase(uri.getScheme())
                && APP_ORIGIN_HOST.equalsIgnoreCase(uri.getHost());
    }

    private class OfflineMusicWebViewClient extends WebViewClient {

        /**
         * Keeps the WebView on the app's own pages. AndroidBridge is attached to the
         * WebView itself, so any other site loaded here could call it; links to other
         * sites open in the browser instead.
         */
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (isAppOrigin(uri)) {
                return false;
            }
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (Exception e) {
                Log.w(TAG, "No app to open external link: " + uri);
            }
            return true;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            applyCutoutInsetsToWebView();
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            String path = url.getPath();
            if (path == null)
                return null;

            // 1. Assets via WebViewAssetLoader
            WebResourceResponse assetResp = assetLoader.shouldInterceptRequest(url);
            if (assetResp != null)
                return assetResp;

            // 1b. Static root files (styles.css, app.js, index.html, etc.)
            if (!path.startsWith("/api/")) {
                String cleanPath = path.startsWith("/") ? path.substring(1) : path;
                if (cleanPath.startsWith("assets/"))
                    cleanPath = cleanPath.substring("assets/".length());
                if (cleanPath.isEmpty())
                    cleanPath = "index.html";

                try {
                    InputStream is = getAssets().open(cleanPath);
                    String mime = "text/plain";
                    String encoding = "UTF-8";
                    if (cleanPath.endsWith(".woff2"))
                        mime = "font/woff2";
                    else if (cleanPath.endsWith(".css"))
                        mime = "text/css";
                    else if (cleanPath.endsWith(".js"))
                        mime = "application/javascript";
                    else if (cleanPath.endsWith(".svg"))
                        mime = "image/svg+xml";
                    else if (cleanPath.endsWith(".html"))
                        mime = "text/html";
                    else if (cleanPath.endsWith(".json"))
                        mime = "application/json";
                    else if (cleanPath.endsWith(".png")) {
                        mime = "image/png";
                        encoding = null;
                    } else if (cleanPath.endsWith(".jpg") || cleanPath.endsWith(".jpeg")) {
                        mime = "image/jpeg";
                        encoding = null;
                    } else if (cleanPath.endsWith(".webp")) {
                        mime = "image/webp";
                        encoding = null;
                    } else if (cleanPath.endsWith(".ico")) {
                        mime = "image/x-icon";
                        encoding = null;
                    } else if (cleanPath.endsWith(".mp4")) {
                        mime = "video/mp4";
                        encoding = null;
                    } else if (cleanPath.endsWith(".mp3")) {
                        mime = "audio/mpeg";
                        encoding = null;
                    }

                    Map<String, String> headers = new HashMap<>();
                    headers.put("Access-Control-Allow-Origin", "*");
                    return new WebResourceResponse(mime, encoding, 200, "OK", headers, is);
                } catch (Exception ignored) {
                }
            }

            // 1c. Custom Playlists persistence fallback API
            if (path.equals("/api/custom-playlists")) {
                try {
                    File f = new File(getFilesDir(), "user_data_musiqora_custom_playlists.json");
                    String content = "[]";
                    if (f.exists()) {
                        try (FileInputStream fis = new FileInputStream(f);
                                ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
                            byte[] buf = new byte[8192];
                            int len;
                            while ((len = fis.read(buf)) != -1)
                                baos.write(buf, 0, len);
                            content = baos.toString("UTF-8");
                        }
                    }
                    if (content == null || content.trim().isEmpty())
                        content = "[]";
                    String resp = "{\"success\":true,\"playlists\":" + content + "}";
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Access-Control-Allow-Origin", "*");
                    return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                            new ByteArrayInputStream(resp.getBytes(StandardCharsets.UTF_8)));
                } catch (Exception ignored) {
                }
            }

            // 1d. Auth library persistence API
            if (path.equals("/api/auth/library")) {
                try {
                    File f = new File(getFilesDir(), "user_data_musiqora_custom_playlists.json");
                    String playlistsContent = "[]";
                    if (f.exists()) {
                        try (FileInputStream fis = new FileInputStream(f);
                                ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
                            byte[] buf = new byte[8192];
                            int len;
                            while ((len = fis.read(buf)) != -1)
                                baos.write(buf, 0, len);
                            playlistsContent = baos.toString("UTF-8");
                        }
                    }
                    File fLiked = new File(getFilesDir(), "user_data_spotify_liked.json");
                    String likedContent = "[]";
                    if (fLiked.exists()) {
                        try (FileInputStream fis = new FileInputStream(fLiked);
                                ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
                            byte[] buf = new byte[8192];
                            int len;
                            while ((len = fis.read(buf)) != -1)
                                baos.write(buf, 0, len);
                            likedContent = baos.toString("UTF-8");
                        }
                    }
                    if (playlistsContent == null || playlistsContent.trim().isEmpty())
                        playlistsContent = "[]";
                    if (likedContent == null || likedContent.trim().isEmpty())
                        likedContent = "[]";
                    String resp = "{\"success\":true,\"liked_songs\":" + likedContent + ",\"custom_playlists\":"
                            + playlistsContent + "}";
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Access-Control-Allow-Origin", "*");
                    return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                            new ByteArrayInputStream(resp.getBytes(StandardCharsets.UTF_8)));
                } catch (Exception ignored) {
                }
            }

            // 1e. Auth session status API
            if (path.equals("/api/auth/me")) {
                try {
                    File f = new File(getFilesDir(), "user_data_musiqora_user_session.json");
                    if (f.exists()) {
                        try (FileInputStream fis = new FileInputStream(f);
                                ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
                            byte[] buf = new byte[8192];
                            int len;
                            while ((len = fis.read(buf)) != -1)
                                baos.write(buf, 0, len);
                            String userJson = baos.toString("UTF-8");
                            if (userJson != null && !userJson.trim().isEmpty() && !userJson.trim().equals("null")) {
                                String resp = "{\"authenticated\":true,\"user\":" + userJson + "}";
                                Map<String, String> headers = new HashMap<>();
                                headers.put("Access-Control-Allow-Origin", "*");
                                return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                                        new ByteArrayInputStream(resp.getBytes(StandardCharsets.UTF_8)));
                            }
                        }
                    }
                } catch (Exception ignored) {
                }
                String resp = "{\"authenticated\":false,\"user\":null}";
                Map<String, String> headers = new HashMap<>();
                headers.put("Access-Control-Allow-Origin", "*");
                return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                        new ByteArrayInputStream(resp.getBytes(StandardCharsets.UTF_8)));
            }

            // 2. Online multi-category search (Spotify grade)
            if (path.equals("/api/online/search/all")) {
                // Ask the server first (language rules, ranking, duplicate merging); search
                // JioSaavn directly from the phone only when the server can't answer quickly.
                WebResourceResponse viaServer = proxySearchToServer(request);
                if (viaServer != null)
                    return viaServer;
                String q = url.getQueryParameter("q");
                int n = 25;
                try {
                    n = Integer.parseInt(url.getQueryParameter("n"));
                } catch (Exception ignored) {
                }
                return handleOnlineSearchAll(q != null ? q : "", n);
            }

            // 2b. Online autocomplete suggestions
            if (path.equals("/api/online/search/autocomplete")) {
                WebResourceResponse viaServer = proxySearchToServer(request);
                if (viaServer != null)
                    return viaServer;
                String q = url.getQueryParameter("q");
                return handleOnlineAutocomplete(q != null ? q : "");
            }

            // 2c. Legacy simple search (kept for autoplay radio)
            if (path.equals("/api/online/search")) {
                WebResourceResponse viaServer = proxySearchToServer(request);
                if (viaServer != null)
                    return viaServer;
                String q = url.getQueryParameter("q");
                int n = 25;
                try {
                    n = Integer.parseInt(url.getQueryParameter("n"));
                } catch (Exception ignored) {
                }
                return handleOnlineSearch(q != null ? q : "", n);
            }

            // 2d. Universal audio fallback resolution (supports JSON metadata or 307 media
            // stream redirect)
            if (path.equals("/api/resolve/audio")) {
                String title = url.getQueryParameter("title");
                String artist = url.getQueryParameter("artist");
                String query = url.getQueryParameter("query");
                String movie = url.getQueryParameter("movie");
                String language = url.getQueryParameter("language");
                String format = url.getQueryParameter("format");
                if (query != null && !query.isEmpty() && (title == null || title.isEmpty())) {
                    title = query;
                    artist = "";
                }
                return handleResolveAudio(title != null ? title : "", artist != null ? artist : "",
                        movie != null ? movie : "", language != null ? language : "", format != null ? format : "",
                        request.getRequestHeaders());
            }

            // 2e. YouTube Audio Stream Interceptor (plays extracted audio or 307 redirects
            // to 320k stream)
            if (path.startsWith("/api/yt/stream/")) {
                String videoId = path.substring("/api/yt/stream/".length());
                return handleYouTubeAudioStream(videoId, request.getRequestHeaders());
            }

            // 3. Online featured playlists API
            if (path.equals("/api/online/featured")) {
                String languages = url.getQueryParameter("languages");
                return handleOnlineFeatured(languages != null ? languages : "tamil,hindi,english,telugu");
            }

            // 4. Online playlist details API
            if (path.startsWith("/api/online/playlist/")) {
                String listId = path.substring("/api/online/playlist/".length());
                return handleOnlinePlaylist(listId);
            }

            // 4a. Universal Playlist Import API (Spotify, Apple Music, JioSaavn)
            if (path.equals("/api/playlist/import")) {
                String playlistUrl = url.getQueryParameter("url");
                return handlePlaylistImport(playlistUrl != null ? playlistUrl : "");
            }

            // 4b. Artist detail page
            if (path.startsWith("/api/online/artist/")) {
                String artistId = path.substring("/api/online/artist/".length());
                return handleOnlineArtist(artistId);
            }

            // 4c. Album detail page
            if (path.startsWith("/api/online/album/")) {
                String albumId = path.substring("/api/online/album/".length());
                return handleOnlineAlbum(albumId);
            }

            // 5. Online lyrics API
            if (path.equals("/api/online/lyrics")) {
                String track = url.getQueryParameter("track");
                String artist = url.getQueryParameter("artist");
                return handleOnlineLyrics(track != null ? track : "", artist != null ? artist : "");
            }

            // 6. Offline catalog API
            if (path.equals("/api/offline/catalog")) {
                JSONArray catalog = loadOfflineCatalog();
                byte[] b = catalog.toString().getBytes(StandardCharsets.UTF_8);
                Map<String, String> headers = new HashMap<>();
                headers.put("Access-Control-Allow-Origin", "*");
                return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                        new ByteArrayInputStream(b));
            }

            // 7. Offline audio stream
            if (path.startsWith("/api/offline/stream/")) {
                String id = path.substring("/api/offline/stream/".length());
                File audioFile = new File(getOfflineDir(), id + ".mp4");
                return serveAudioStream(audioFile, request.getRequestHeaders());
            }

            // 8. Offline cover image
            if (path.startsWith("/api/offline/cover/")) {
                String id = path.substring("/api/offline/cover/".length());
                File coverFile = new File(getOfflineDir(), id + ".jpg");
                if (coverFile.exists()) {
                    try {
                        InputStream is = new FileInputStream(coverFile);
                        Map<String, String> headers = new HashMap<>();
                        headers.put("Access-Control-Allow-Origin", "*");
                        return new WebResourceResponse("image/jpeg", null, 200, "OK", headers, is);
                    } catch (Exception ignored) {
                    }
                }
                return getDefaultCoverSvg(id);
            }

            // 9. Local device audio stream
            if (path.startsWith("/api/local/stream/")) {
                String idStr = path.substring("/api/local/stream/".length());
                try {
                    long mediaId = Long.parseLong(idStr);
                    Uri contentUri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, mediaId);
                    return serveLocalMediaStream(contentUri, request.getRequestHeaders());
                } catch (Exception e) {
                    Log.e(TAG, "Error serving local stream", e);
                }
            }

            // 9b. Local device album art
            if (path.startsWith("/api/local/cover/")) {
                String albumIdStr = path.substring("/api/local/cover/".length());
                try {
                    long albumId = Long.parseLong(albumIdStr);
                    if (albumId > 0) {
                        Uri artUri = ContentUris.withAppendedId(Uri.parse("content://media/external/audio/albumart"),
                                albumId);
                        InputStream is = getContentResolver().openInputStream(artUri);
                        if (is != null) {
                            Map<String, String> headers = new HashMap<>();
                            headers.put("Access-Control-Allow-Origin", "*");
                            return new WebResourceResponse("image/jpeg", null, 200, "OK", headers, is);
                        }
                    }
                } catch (Exception ignored) {
                }
                return getDefaultCoverSvg(albumIdStr);
            }

            // 10. Universal backend proxy fallback for remote APIs (Jam, Discover Weekly,
            // Release Radar, Smart Recos, etc.)
            if (path.startsWith("/api/")) {
                // IMPORTANT: In Android WebView, WebResourceRequest does NOT expose the HTTP
                // request body.
                // Proxying POST/PUT/DELETE requests through HttpURLConnection strips the
                // payload and causes
                // "Invalid JSON payload" errors on authentication, login and sync endpoints.
                // Returning null allows WebView's native Chromium network engine to handle
                // non-GET requests with full payload.
                String reqMethod = request.getMethod();
                if (reqMethod != null && !reqMethod.equalsIgnoreCase("GET")) {
                    return null;
                }

                WebResourceResponse proxied = proxyApiRequest(request);
                if (proxied != null)
                    return proxied;

                if (path.equals("/api/online/discover-weekly") || path.equals("/api/online/release-radar")) {
                    return jsonResponse("{\"tracks\":[]}".getBytes(StandardCharsets.UTF_8));
                }
                if (path.equals("/api/online/smart-recommendations")) {
                    return jsonResponse("{\"recommendations\":[]}".getBytes(StandardCharsets.UTF_8));
                }
                if (path.startsWith("/api/jam/")) {
                    return jsonResponse(
                            "{\"success\":false,\"error\":\"Jam server unreachable. Please connect to Musiqora server.\"}"
                                    .getBytes(StandardCharsets.UTF_8));
                }
            }

            return super.shouldInterceptRequest(view, request);
        }

        private WebResourceResponse proxyApiRequest(WebResourceRequest request) {
            return proxyApiRequest(request, false);
        }

        /** Server-first search; null means "use the phone's own JioSaavn search". */
        private WebResourceResponse proxySearchToServer(WebResourceRequest request) {
            if (!MainActivity.this.isServerRecentlyReachable()) {
                // Don't make the user wait for a sleeping or missing server, but check on it in
                // the background so the next search can use it again.
                MainActivity.this.kickServerPingThrottled();
                return null;
            }
            WebResourceResponse res = proxyApiRequest(request, true);
            if (res == null)
                MainActivity.this.kickServerPingThrottled(); // the ping updates the status
            return res;
        }

        /**
         * Forwards a GET /api/ request to the Musiqora server.
         *
         * quick = true: one short attempt at the current server, for requests the phone can also
         * answer itself (search). Any failure or HTTP error returns null.
         *
         * quick = false: the current server, then the cloud server if a home-PC server is down.
         * One retry for a dropped connection or a 502/503/504 while the cloud server wakes up, and
         * long timeouts, because a sleeping free-plan server needs up to a minute.
         */
        private WebResourceResponse proxyApiRequest(WebResourceRequest request, boolean quick) {
            Uri uri = request.getUrl();
            String query = uri.getQuery();
            String suffix = uri.getPath() + (query != null && !query.isEmpty() ? "?" + query : "");
            String primaryBase = MainActivity.this.getServerUrl();
            List<String> bases = new ArrayList<>();
            bases.add(primaryBase);
            if (!quick && !CLOUD_SERVER_URL.equals(primaryBase))
                bases.add(CLOUD_SERVER_URL);

            for (String base : bases) {
                boolean lan = isLanUrl(base);
                int attempts = (quick || lan) ? 1 : 2;
                for (int attempt = 0; attempt < attempts; attempt++) {
                    HttpURLConnection conn = null;
                    try {
                        conn = (HttpURLConnection) new URL(base + suffix).openConnection();
                        conn.setRequestMethod("GET");
                        if (quick) {
                            conn.setConnectTimeout(lan ? 1500 : 4000);
                            conn.setReadTimeout(10000);
                        } else {
                            conn.setConnectTimeout(lan ? LAN_CONNECT_TIMEOUT_MS : CLOUD_CONNECT_TIMEOUT_MS);
                            conn.setReadTimeout(lan ? LAN_READ_TIMEOUT_MS : CLOUD_READ_TIMEOUT_MS);
                        }
                        conn.setInstanceFollowRedirects(true);
                        Map<String, String> reqHeaders = request.getRequestHeaders();
                        if (reqHeaders != null) {
                            for (Map.Entry<String, String> e : reqHeaders.entrySet()) {
                                String key = e.getKey();
                                // Leave Accept-Encoding to HttpURLConnection, which then unzips
                                // gzip replies itself; forwarding the WebView's value would hand
                                // compressed bytes to the page.
                                if (!"host".equalsIgnoreCase(key) && !"accept-encoding".equalsIgnoreCase(key)) {
                                    conn.setRequestProperty(key, e.getValue());
                                }
                            }
                        }

                        int code = conn.getResponseCode();
                        boolean waking = code == 502 || code == 503 || code == 504;
                        if (waking && attempt + 1 < attempts) {
                            conn.disconnect();
                            sleepQuietly(2000);
                            continue;
                        }
                        if (quick && code >= 400) {
                            conn.disconnect();
                            return null;
                        }
                        if (!waking) {
                            MainActivity.this.markServerReachable(true);
                            if (!base.equals(primaryBase))
                                MainActivity.this.setServerUrl(base);
                        }
                        return buildProxyResponse(conn, code);
                    } catch (UnknownHostException e) {
                        // No DNS answer: offline, or the host is gone. Retrying won't help.
                        if (conn != null)
                            conn.disconnect();
                        break;
                    } catch (Exception e) {
                        if (conn != null)
                            conn.disconnect();
                        Log.w(TAG, "Server request failed (" + base + ", try " + (attempt + 1) + "): " + e.getMessage());
                        // A timeout already waited the full budget; don't double it.
                        if (quick || e instanceof SocketTimeoutException)
                            break;
                        if (attempt + 1 < attempts)
                            sleepQuietly(1000);
                    }
                }
            }
            if (!quick) {
                MainActivity.this.markServerReachable(false);
                MainActivity.this.startServerDiscovery(false);
            }
            return null;
        }

        private WebResourceResponse buildProxyResponse(HttpURLConnection conn, int code) throws IOException {
            String mime = conn.getContentType();
            if (mime == null || mime.isEmpty())
                mime = "application/json";
            InputStream is = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (is == null)
                is = new ByteArrayInputStream(new byte[0]);

            Map<String, String> resHeaders = new HashMap<>();
            resHeaders.put("Access-Control-Allow-Origin", "*");
            resHeaders.put("Access-Control-Allow-Methods", "GET, POST, OPTIONS, PUT, DELETE");
            resHeaders.put("Access-Control-Allow-Headers", "*");

            String encoding = "UTF-8";
            if (mime.startsWith("image/") || mime.startsWith("audio/") || mime.startsWith("video/")) {
                encoding = null;
            }
            // WebResourceResponse needs a non-empty reason phrase.
            String reason = conn.getResponseMessage();
            if (reason == null || reason.trim().isEmpty())
                reason = code < 400 ? "OK" : "Error";
            return new WebResourceResponse(mime.split(";")[0].trim(), encoding, code, reason, resHeaders, is);
        }

        private void sleepQuietly(long ms) {
            try {
                Thread.sleep(ms);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }

        /**
         * Multi-category Spotify-grade search: Top Result + Songs + Artists + Albums +
         * Playlists.
         */
        private static int getSongRelevance(JSONObject s, String qLower) {
            String t = s.optString("title", "").toLowerCase().trim();
            String a = s.optString("artist", "").toLowerCase().trim();
            // Song Title Matching (Highest Priority)
            if (t.equals(qLower))
                return 0;
            if (t.startsWith(qLower))
                return 1;
            for (String w : t.split("\\s+")) {
                if (w.startsWith(qLower))
                    return 2;
            }
            if (t.contains(qLower))
                return 3;
            // Artist Name Matching (Much Lower Priority)
            if (a.equals(qLower))
                return 10;
            if (a.startsWith(qLower))
                return 11;
            for (String w : a.split("\\s+")) {
                if (w.startsWith(qLower))
                    return 12;
            }
            if (a.contains(qLower))
                return 13;
            return 20;
        }

        private WebResourceResponse handleOnlineSearchAll(String query, int limit) {
            try {
                if (query.trim().isEmpty()) {
                    String empty = "{\"top_result\":null,\"songs\":[],\"artists\":[],\"albums\":[],\"playlists\":[]}";
                    return jsonResponse(empty.getBytes(StandardCharsets.UTF_8));
                }
                String encQ = URLEncoder.encode(query, "UTF-8");
                String urlAuto = "https://www.jiosaavn.com/api.php?__call=autocomplete.get&query=" + encQ
                        + "&_format=json&_marker=0&ctx=android";
                String urlSongs = "https://www.jiosaavn.com/api.php?__call=search.getResults&q=" + encQ
                        + "&_format=json&api_version=4&ctx=android&n=" + limit + "&p=1";
                String urlWild = "https://www.jiosaavn.com/api.php?__call=search.getResults&q=" + encQ
                        + "*&_format=json&api_version=4&ctx=android&n=" + limit + "&p=1";

                final String[] results = new String[3];
                Thread t1 = new Thread(() -> {
                    results[0] = executeHttpGet(urlAuto, 8000);
                });
                Thread t2 = new Thread(() -> {
                    results[1] = executeHttpGet(urlSongs, 8000);
                });
                Thread t3 = new Thread(() -> {
                    results[2] = executeHttpGet(urlWild, 8000);
                });
                t1.start();
                t2.start();
                t3.start();
                try {
                    t1.join(8500);
                } catch (Exception ignored) {
                }
                try {
                    t2.join(8500);
                } catch (Exception ignored) {
                }
                try {
                    t3.join(8500);
                } catch (Exception ignored) {
                }

                JSONObject dataAuto = new JSONObject();
                if (results[0] != null && !results[0].trim().isEmpty()) {
                    try {
                        dataAuto = new JSONObject(results[0].trim());
                    } catch (Exception e) {
                        Log.e(TAG, "Failed parsing autocomplete JSON: " + e.getMessage());
                    }
                }

                JSONObject dataSongs = new JSONObject();
                if (results[1] != null && !results[1].trim().isEmpty()) {
                    try {
                        dataSongs = new JSONObject(results[1].trim());
                    } catch (Exception e) {
                        Log.e(TAG, "Failed parsing songs search JSON: " + e.getMessage());
                    }
                }

                JSONObject dataWild = new JSONObject();
                if (results[2] != null && !results[2].trim().isEmpty()) {
                    try {
                        dataWild = new JSONObject(results[2].trim());
                    } catch (Exception e) {
                        Log.e(TAG, "Failed parsing wild search JSON: " + e.getMessage());
                    }
                }

                // Format and merge songs from wild and standard search (deduplicated)
                java.util.List<JSONObject> songList = new java.util.ArrayList<>();
                java.util.HashSet<String> seenIds = new java.util.HashSet<>();

                JSONArray wildArr = dataWild.optJSONArray("results");
                if (wildArr != null) {
                    for (int i = 0; i < wildArr.length(); i++) {
                        JSONObject raw = wildArr.getJSONObject(i);
                        String sid = raw.optString("id", raw.optString("title"));
                        if (!sid.isEmpty() && !seenIds.contains(sid)) {
                            seenIds.add(sid);
                            JSONObject song = formatSaavnSongJson(raw);
                            if (song != null)
                                songList.add(song);
                        }
                    }
                }

                JSONArray songArr = dataSongs.optJSONArray("results");
                if (songArr != null) {
                    for (int i = 0; i < songArr.length(); i++) {
                        JSONObject raw = songArr.getJSONObject(i);
                        String sid = raw.optString("id", raw.optString("title"));
                        if (!sid.isEmpty() && !seenIds.contains(sid)) {
                            seenIds.add(sid);
                            JSONObject song = formatSaavnSongJson(raw);
                            if (song != null)
                                songList.add(song);
                        }
                    }
                }

                // Relevance sort: prioritize title prefix and keyword matches
                final String qLower = query.toLowerCase().trim();
                java.util.Collections.sort(songList, (a, b) -> {
                    int scoreA = getSongRelevance(a, qLower);
                    int scoreB = getSongRelevance(b, qLower);
                    return Integer.compare(scoreA, scoreB);
                });

                JSONArray formattedSongs = new JSONArray();
                for (JSONObject s : songList) {
                    formattedSongs.put(s);
                }

                // Fallback to songs in autocomplete data if search.getResults returned 0
                if (formattedSongs.length() == 0 && dataAuto.optJSONObject("songs") != null) {
                    JSONArray autoSongs = dataAuto.optJSONObject("songs").optJSONArray("data");
                    if (autoSongs != null) {
                        for (int i = 0; i < autoSongs.length(); i++) {
                            JSONObject as = autoSongs.getJSONObject(i);
                            String rawId = as.optString("id",
                                    String.valueOf(Math.abs(as.optString("title", "").hashCode())));
                            JSONObject s = new JSONObject();
                            s.put("id", "saavn_" + rawId);
                            s.put("raw_id", rawId);
                            s.put("title", cleanHtml(as.optString("title", "Unknown Title")));
                            s.put("artist", cleanHtml(as.optString("description", as.optString("subtitle", "Artist"))));
                            s.put("album", cleanHtml(as.optString("album", "")));
                            s.put("duration", "3:30");
                            s.put("duration_seconds", 210);
                            s.put("cover_url", fixCoverUrl(as.optString("image", "")));
                            s.put("stream_url", "");
                            s.put("source", "jiosaavn");
                            s.put("badge", "Studio 320k");
                            s.put("year", "");
                            s.put("has_lyrics", false);
                            s.put("has_320kbps", true);
                            formattedSongs.put(s);
                        }
                    }
                }

                // Format top result - validate against query
                JSONObject topResult = null;
                JSONArray topList = dataAuto.optJSONObject("topquery") != null
                        ? dataAuto.optJSONObject("topquery").optJSONArray("data")
                        : null;
                JSONObject validTop = null;
                if (topList != null && topList.length() > 0) {
                    JSONObject rawTop = topList.getJSONObject(0);
                    String tType = rawTop.optString("type", "song");
                    String tTitle = cleanHtml(rawTop.optString("title", ""));
                    String tImage = fixCoverUrl(rawTop.optString("image", ""));
                    String tId = rawTop.optString("id", "");

                    String tTitleLower = tTitle.toLowerCase().trim();
                    boolean matchesQuery = tTitleLower.contains(qLower);
                    if (!matchesQuery) {
                        for (String w : tTitleLower.split("\\s+")) {
                            if (w.startsWith(qLower)) {
                                matchesQuery = true;
                                break;
                            }
                        }
                    }
                    if (!matchesQuery && qLower.length() >= 3) {
                        for (String qw : qLower.split("\\s+")) {
                            if (!qw.isEmpty() && tTitleLower.contains(qw)) {
                                matchesQuery = true;
                                break;
                            }
                        }
                    }

                    if (matchesQuery) {
                        JSONObject matchedSong = null;
                        if ("song".equals(tType)) {
                            for (int i = 0; i < formattedSongs.length(); i++) {
                                JSONObject s = formattedSongs.getJSONObject(i);
                                if (tId.equals(s.optString("raw_id"))
                                        || tTitle.equalsIgnoreCase(s.optString("title"))) {
                                    matchedSong = s;
                                    break;
                                }
                            }
                            if (matchedSong == null && formattedSongs.length() > 0) {
                                matchedSong = formattedSongs.getJSONObject(0);
                            }
                        }

                        validTop = new JSONObject();
                        validTop.put("type", tType);
                        validTop.put("id", tId);
                        validTop.put("title", tTitle);
                        validTop.put("subtitle",
                                cleanHtml(rawTop.optString("description", rawTop.optString("extra", tType))));
                        validTop.put("cover_url", tImage);
                        if (matchedSong != null)
                            validTop.put("song", matchedSong);
                    }
                }

                // Give importance to song name than artist name
                JSONObject songTitleMatch = null;
                for (int i = 0; i < formattedSongs.length(); i++) {
                    JSONObject s = formattedSongs.getJSONObject(i);
                    if (getSongRelevance(s, qLower) <= 3) {
                        songTitleMatch = s;
                        break;
                    }
                }

                if (songTitleMatch != null && (validTop == null || "artist".equals(validTop.optString("type"))
                        || "song".equals(validTop.optString("type")))) {
                    topResult = new JSONObject();
                    topResult.put("type", "song");
                    topResult.put("id", songTitleMatch.optString("raw_id"));
                    topResult.put("title", songTitleMatch.optString("title"));
                    topResult.put("subtitle", "Song \u2022 " + songTitleMatch.optString("artist"));
                    topResult.put("cover_url", songTitleMatch.optString("cover_url"));
                    topResult.put("song", songTitleMatch);
                } else if (validTop != null) {
                    topResult = validTop;
                } else if (formattedSongs.length() > 0) {
                    JSONObject s0 = formattedSongs.getJSONObject(0);
                    topResult = new JSONObject();
                    topResult.put("type", "song");
                    topResult.put("id", s0.optString("raw_id"));
                    topResult.put("title", s0.optString("title"));
                    topResult.put("subtitle", "Song \u2022 " + s0.optString("artist"));
                    topResult.put("cover_url", s0.optString("cover_url"));
                    topResult.put("song", s0);
                }

                // Format artists
                JSONArray formattedArtists = new JSONArray();
                JSONObject artistsObj = dataAuto.optJSONObject("artists");
                if (artistsObj != null) {
                    JSONArray artistData = artistsObj.optJSONArray("data");
                    if (artistData != null) {
                        for (int i = 0; i < artistData.length(); i++) {
                            JSONObject a = artistData.getJSONObject(i);
                            JSONObject fa = new JSONObject();
                            fa.put("id", a.optString("id"));
                            fa.put("name", cleanHtml(a.optString("title")));
                            fa.put("cover_url", fixCoverUrl(a.optString("image")));
                            fa.put("subtitle", "Artist");
                            formattedArtists.put(fa);
                        }
                    }
                }

                // Format albums
                JSONArray formattedAlbums = new JSONArray();
                JSONObject albumsObj = dataAuto.optJSONObject("albums");
                if (albumsObj != null) {
                    JSONArray albumData = albumsObj.optJSONArray("data");
                    if (albumData != null) {
                        for (int i = 0; i < albumData.length(); i++) {
                            JSONObject alb = albumData.getJSONObject(i);
                            JSONObject fa = new JSONObject();
                            fa.put("id", alb.optString("id"));
                            fa.put("title", cleanHtml(alb.optString("title")));
                            fa.put("cover_url", fixCoverUrl(alb.optString("image")));
                            fa.put("subtitle", "Album");
                            formattedAlbums.put(fa);
                        }
                    }
                }

                // Format playlists
                JSONArray formattedPlaylists = new JSONArray();
                JSONObject playlistsObj = dataAuto.optJSONObject("playlists");
                if (playlistsObj != null) {
                    JSONArray plData = playlistsObj.optJSONArray("data");
                    if (plData != null) {
                        for (int i = 0; i < plData.length(); i++) {
                            JSONObject pl = plData.getJSONObject(i);
                            JSONObject fp = new JSONObject();
                            fp.put("id", pl.optString("id"));
                            fp.put("title", cleanHtml(pl.optString("title")));
                            fp.put("cover_url", fixCoverUrl(pl.optString("image")));
                            fp.put("subtitle", "Playlist");
                            formattedPlaylists.put(fp);
                        }
                    }
                }

                JSONObject out = new JSONObject();
                out.put("top_result", topResult != null ? topResult : JSONObject.NULL);
                out.put("songs", formattedSongs);
                out.put("artists", formattedArtists);
                out.put("albums", formattedAlbums);
                out.put("playlists", formattedPlaylists);
                out.put("yt_songs", new JSONArray());

                return jsonResponse(out.toString().getBytes(StandardCharsets.UTF_8));
            } catch (Exception e) {
                Log.e(TAG, "SearchAll error", e);
                String empty = "{\"top_result\":null,\"songs\":[],\"artists\":[],\"albums\":[],\"playlists\":[],\"yt_songs\":[]}";
                return jsonResponse(empty.getBytes(StandardCharsets.UTF_8));
            }
        }

        /**
         * Resolves alternative audio stream if original playback fails. Supports direct
         * 307 media redirect or JSON metadata.
         */
        private WebResourceResponse handleResolveAudio(String title, String artist, String movie, String language,
                String format, Map<String, String> requestHeaders) {
            try {
                String cleanT = cleanSearchTitle(title);
                String cleanA = cleanSearchTitle(artist);
                String cleanM = cleanAlbumName(movie);

                if (cleanT.isEmpty() && cleanA.isEmpty()) {
                    return jsonResponse("{\"error\":\"Empty query\"}".getBytes(StandardCharsets.UTF_8));
                }

                // Use the high-accuracy scorer that verifies title, artist, movie and penalizes
                // mashups
                JSONObject resolved = resolveSaavnSongAccurate(cleanT, cleanA, 0, cleanM, null, null);
                if (resolved != null) {
                    String resolvedStream = resolved.optString("stream_url", "");
                    // Ensure stream is a real http(s) URL and NOT a recursive /api/resolve/audio
                    // placeholder
                    if (resolvedStream.startsWith("http") && !resolvedStream.contains("/api/resolve/audio")) {
                        boolean isJson = "json".equalsIgnoreCase(format);
                        if (!isJson) {
                            return proxyMediaStream(resolvedStream, requestHeaders);
                        }

                        JSONObject out = new JSONObject();
                        out.put("found", true);
                        out.put("stream_url", resolvedStream);
                        out.put("source", "jiosaavn_320k");
                        out.put("title", resolved.optString("title", cleanT));
                        out.put("artist", resolved.optString("artist", cleanA));
                        out.put("cover_url", resolved.optString("cover_url", ""));
                        return jsonResponse(out.toString().getBytes(StandardCharsets.UTF_8));
                    }
                }

                return jsonResponse("{\"found\":false,\"stream_url\":\"\"}".getBytes(StandardCharsets.UTF_8));
            } catch (Exception e) {
                Log.e(TAG, "ResolveAudio error", e);
                return jsonResponse("{\"found\":false,\"stream_url\":\"\"}".getBytes(StandardCharsets.UTF_8));
            }
        }

        /**
         * Resolves and proxies YouTube audio streams:
         * Priority 1: Backend server.py (yt-dlp, Android/iOS client emulation,
         * multi-client bypass)
         * Priority 2: Standalone JioSaavn accurate matching (when server.py is offline)
         * Priority 3: Standalone Apple iTunes API safety net (zero rate-limit, official
         * 256k AAC)
         */
        private WebResourceResponse handleYouTubeAudioStream(String videoId, Map<String, String> requestHeaders) {
            try {
                if (videoId == null || videoId.isEmpty())
                    return null;

                // 1. Primary: Delegate to server.py backend which has yt-dlp & stream recovery
                String serverBase = MainActivity.this.getServerUrl();
                if (serverBase != null && !serverBase.trim().isEmpty()) {
                    String serverStreamUrl = serverBase.replaceAll("/+$", "") + "/api/yt/stream/" + videoId;
                    WebResourceResponse backendStream = proxyMediaStream(serverStreamUrl, requestHeaders);
                    if (backendStream != null && backendStream.getStatusCode() >= 200
                            && backendStream.getStatusCode() < 400) {
                        return backendStream;
                    }
                }

                // 2. Standalone fallback (when server.py is unreachable): Extract title & match
                // against 320k catalog
                String oembedUrl = "https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=" + videoId
                        + "&format=json";
                String oeJson = executeHttpGet(oembedUrl, 5000);
                String title = "";
                String author = "";
                if (oeJson != null && oeJson.startsWith("{")) {
                    JSONObject oe = new JSONObject(oeJson);
                    title = cleanSearchTitle(oe.optString("title", ""));
                    author = oe.optString("author_name", "");
                }
                if (title.isEmpty())
                    title = videoId;
                JSONObject resolved = resolveSaavnSongAccurate(title, author, 0, "", null, null);
                if (resolved != null) {
                    String streamUrl = resolved.optString("stream_url", "");
                    if (streamUrl.startsWith("http") && !streamUrl.contains("/api/resolve/audio")) {
                        return proxyMediaStream(streamUrl, requestHeaders);
                    }
                }

                // 3. Standalone Safety Net: Apple iTunes search API (zero rate-limit, official
                // 256kbps AAC)
                try {
                    String q = URLEncoder.encode(title + " " + author, "UTF-8");
                    String itunesUrl = "https://itunes.apple.com/search?term=" + q + "&media=music&entity=song&limit=1";
                    String itJson = executeHttpGet(itunesUrl, 4000);
                    if (itJson != null && itJson.contains("\"previewUrl\"")) {
                        JSONObject itObj = new JSONObject(itJson);
                        JSONArray results = itObj.optJSONArray("results");
                        if (results != null && results.length() > 0) {
                            String preview = results.getJSONObject(0).optString("previewUrl");
                            if (preview != null && preview.startsWith("http")) {
                                return proxyMediaStream(preview, requestHeaders);
                            }
                        }
                    }
                } catch (Exception ignored) {
                }
            } catch (Exception e) {
                Log.e(TAG, "handleYouTubeAudioStream error", e);
            }
            return null;
        }

        /**
         * Direct proxy for media streams with cross-protocol redirect follower and
         * range request (HTTP 206) support.
         */
        private WebResourceResponse proxyMediaStream(String directUrl, Map<String, String> requestHeaders) {
            String currentUrl = directUrl;
            int redirects = 0;
            HttpURLConnection conn = null;
            try {
                while (redirects < 5) {
                    URL mediaUrl = new URL(currentUrl);
                    conn = (HttpURLConnection) mediaUrl.openConnection();
                    conn.setInstanceFollowRedirects(false);
                    conn.setConnectTimeout(8000);
                    conn.setReadTimeout(15000);
                    conn.setRequestProperty("User-Agent",
                            "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36");
                    if (requestHeaders != null) {
                        for (Map.Entry<String, String> entry : requestHeaders.entrySet()) {
                            if ("range".equalsIgnoreCase(entry.getKey())) {
                                conn.setRequestProperty("Range", entry.getValue());
                                break;
                            }
                        }
                    }
                    conn.connect();
                    int status = conn.getResponseCode();
                    if (status == HttpURLConnection.HTTP_MOVED_PERM || status == HttpURLConnection.HTTP_MOVED_TEMP
                            || status == 307 || status == 308) {
                        String loc = conn.getHeaderField("Location");
                        conn.disconnect();
                        if (loc != null && !loc.trim().isEmpty()) {
                            currentUrl = loc.trim();
                            redirects++;
                            continue;
                        }
                    }
                    if (status >= 400) {
                        conn.disconnect();
                        return null;
                    }
                    break;
                }

                if (conn == null)
                    return null;

                int status = conn.getResponseCode();
                String contentType = conn.getContentType();
                if (contentType == null || contentType.isEmpty())
                    contentType = "audio/mp4";
                Map<String, String> headers = new HashMap<>();
                headers.put("Access-Control-Allow-Origin", "*");
                headers.put("Accept-Ranges", "bytes");
                String cl = conn.getHeaderField("Content-Length");
                if (cl != null)
                    headers.put("Content-Length", cl);
                String cr = conn.getHeaderField("Content-Range");
                if (cr != null)
                    headers.put("Content-Range", cr);
                return new WebResourceResponse(contentType, null, status, status == 206 ? "Partial Content" : "OK",
                        headers, conn.getInputStream());
            } catch (Exception e) {
                Log.e(TAG, "Failed to proxy media stream: " + directUrl, e);
                if (conn != null) {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                    }
                }
                return null;
            }
        }

        /**
         * Instant autocomplete suggestions while user types.
         */
        private WebResourceResponse handleOnlineAutocomplete(String query) {
            try {
                if (query.trim().isEmpty())
                    return emptyJsonArrayResponse();
                String encQ = URLEncoder.encode(query, "UTF-8");
                String url = "https://www.jiosaavn.com/api.php?__call=autocomplete.get&query=" + encQ
                        + "&_format=json&_marker=0&ctx=android";
                String jsonStr = executeHttpGet(url, 5000);
                if (jsonStr == null)
                    return emptyJsonArrayResponse();

                JSONObject d = new JSONObject(jsonStr);
                JSONArray suggestions = new JSONArray();
                // Top query results
                JSONObject topq = d.optJSONObject("topquery");
                if (topq != null) {
                    JSONArray topData = topq.optJSONArray("data");
                    if (topData != null) {
                        for (int i = 0; i < Math.min(topData.length(), 3); i++) {
                            JSONObject item = topData.getJSONObject(i);
                            JSONObject s = new JSONObject();
                            s.put("type", item.optString("type", "query"));
                            s.put("id", item.optString("id"));
                            s.put("title", cleanHtml(item.optString("title")));
                            s.put("subtitle", cleanHtml(item.optString("description", item.optString("extra", ""))));
                            s.put("cover_url", fixCoverUrl(item.optString("image")));
                            suggestions.put(s);
                        }
                    }
                }
                // Artist suggestions
                JSONObject artistsObj = d.optJSONObject("artists");
                if (artistsObj != null) {
                    JSONArray artistData = artistsObj.optJSONArray("data");
                    if (artistData != null) {
                        for (int i = 0; i < Math.min(artistData.length(), 3); i++) {
                            JSONObject item = artistData.getJSONObject(i);
                            JSONObject s = new JSONObject();
                            s.put("type", "artist");
                            s.put("id", item.optString("id"));
                            s.put("title", cleanHtml(item.optString("title")));
                            s.put("subtitle", "Artist");
                            s.put("cover_url", fixCoverUrl(item.optString("image")));
                            suggestions.put(s);
                        }
                    }
                }
                // Song suggestions
                JSONObject songsObj = d.optJSONObject("songs");
                if (songsObj != null) {
                    JSONArray songData = songsObj.optJSONArray("data");
                    if (songData != null) {
                        for (int i = 0; i < Math.min(songData.length(), 4); i++) {
                            JSONObject item = songData.getJSONObject(i);
                            JSONObject s = new JSONObject();
                            s.put("type", "song");
                            s.put("id", item.optString("id"));
                            s.put("title", cleanHtml(item.optString("title")));
                            s.put("subtitle", cleanHtml(item.optString("description", "Song")));
                            s.put("cover_url", fixCoverUrl(item.optString("image")));
                            suggestions.put(s);
                        }
                    }
                }
                return jsonResponse(suggestions.toString().getBytes(StandardCharsets.UTF_8));
            } catch (Exception e) {
                Log.e(TAG, "Autocomplete error", e);
                return emptyJsonArrayResponse();
            }
        }

        /**
         * Artist detail page with top songs.
         */
        private WebResourceResponse handleOnlineArtist(String artistId) {
            try {
                String url = "https://www.jiosaavn.com/api.php?__call=artist.getArtistPageDetails&artistId=" + artistId
                        + "&n_song=30&n_album=10&_format=json&api_version=4&ctx=android";
                String jsonStr = executeHttpGet(url, 8000);
                if (jsonStr == null)
                    return emptyJsonObjectResponse();

                JSONObject d = new JSONObject(jsonStr);
                JSONArray topSongsOut = new JSONArray();
                JSONObject topSongsObj = d.optJSONObject("topSongs");
                if (topSongsObj != null) {
                    JSONArray topSongsArr = topSongsObj.optJSONArray("songs");
                    if (topSongsArr != null) {
                        for (int i = 0; i < topSongsArr.length(); i++) {
                            JSONObject song = formatSaavnSongJson(topSongsArr.getJSONObject(i));
                            if (song != null)
                                topSongsOut.put(song);
                        }
                    }
                }

                JSONArray topAlbumsOut = new JSONArray();
                JSONObject topAlbumsObj = d.optJSONObject("topAlbums");
                if (topAlbumsObj != null) {
                    JSONArray topAlbumsArr = topAlbumsObj.optJSONArray("albums");
                    if (topAlbumsArr != null) {
                        for (int i = 0; i < topAlbumsArr.length(); i++) {
                            JSONObject alb = topAlbumsArr.getJSONObject(i);
                            JSONObject fa = new JSONObject();
                            fa.put("id", alb.optString("id"));
                            fa.put("title", cleanHtml(alb.optString("title")));
                            fa.put("year", alb.optString("year"));
                            fa.put("cover_url", fixCoverUrl(alb.optString("image")));
                            topAlbumsOut.put(fa);
                        }
                    }
                }

                JSONObject out = new JSONObject();
                out.put("id", artistId);
                out.put("name", cleanHtml(d.optString("name", "Artist")));
                out.put("cover_url", fixCoverUrl(d.optString("image", "")));
                out.put("follower_count", d.optString("follower_count", ""));
                out.put("is_verified", d.optBoolean("isVerified", true));
                out.put("top_songs", topSongsOut);
                out.put("top_albums", topAlbumsOut);

                return jsonResponse(out.toString().getBytes(StandardCharsets.UTF_8));
            } catch (Exception e) {
                Log.e(TAG, "Artist detail error", e);
                return emptyJsonObjectResponse();
            }
        }

        /**
         * Album detail with full tracklist.
         */
        private WebResourceResponse handleOnlineAlbum(String albumId) {
            try {
                String url = "https://www.jiosaavn.com/api.php?__call=content.getAlbumDetails&albumid=" + albumId
                        + "&_format=json&api_version=4&ctx=android";
                String jsonStr = executeHttpGet(url, 8000);
                if (jsonStr == null)
                    return emptyJsonObjectResponse();

                JSONObject d = new JSONObject(jsonStr);
                JSONArray rawSongs = d.optJSONArray("list");
                JSONArray songsOut = new JSONArray();
                if (rawSongs != null) {
                    for (int i = 0; i < rawSongs.length(); i++) {
                        JSONObject song = formatSaavnSongJson(rawSongs.getJSONObject(i));
                        if (song != null)
                            songsOut.put(song);
                    }
                }

                String yearStr = "";
                Object moreInfo = d.opt("more_info");
                if (moreInfo instanceof JSONObject) {
                    yearStr = ((JSONObject) moreInfo).optString("year", "");
                }

                JSONObject out = new JSONObject();
                out.put("id", albumId);
                out.put("title", cleanHtml(d.optString("title", "Album")));
                out.put("artist", cleanHtml(d.optString("music", d.optString("subtitle", ""))));
                out.put("year", yearStr);
                out.put("cover_url", fixCoverUrl(d.optString("image", "")));
                out.put("songs", songsOut);

                return jsonResponse(out.toString().getBytes(StandardCharsets.UTF_8));
            } catch (Exception e) {
                Log.e(TAG, "Album detail error", e);
                return emptyJsonObjectResponse();
            }
        }

        private WebResourceResponse jsonResponse(byte[] data) {
            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                    new ByteArrayInputStream(data));
        }

        private WebResourceResponse handleOnlineSearch(String query, int limit) {
            try {
                if (query.trim().isEmpty())
                    return emptyJsonArrayResponse();
                String encQuery = URLEncoder.encode(query, "UTF-8");
                String url = "https://www.jiosaavn.com/api.php?__call=search.getResults&q=" + encQuery
                        + "&_format=json&api_version=4&ctx=android&n=" + limit + "&p=1";
                String jsonStr = executeHttpGet(url, 7000);
                if (jsonStr == null)
                    return emptyJsonArrayResponse();

                JSONObject root = new JSONObject(jsonStr);
                JSONArray results = root.optJSONArray("results");
                if (results == null)
                    return emptyJsonArrayResponse();

                JSONArray out = new JSONArray();
                for (int i = 0; i < results.length(); i++) {
                    JSONObject item = results.getJSONObject(i);
                    JSONObject song = formatSaavnSongJson(item);
                    if (song != null)
                        out.put(song);
                }

                byte[] b = out.toString().getBytes(StandardCharsets.UTF_8);
                Map<String, String> headers = new HashMap<>();
                headers.put("Access-Control-Allow-Origin", "*");
                return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                        new ByteArrayInputStream(b));
            } catch (Exception e) {
                Log.e(TAG, "Search error", e);
                return emptyJsonArrayResponse();
            }
        }

        private WebResourceResponse handleOnlineFeatured(String languages) {
            try {
                if (languages == null || languages.isEmpty())
                    languages = "tamil,hindi,english,telugu";
                String encLang = URLEncoder.encode(languages, "UTF-8");
                String url = "https://www.jiosaavn.com/api.php?__call=content.getFeaturedPlaylists&languages=" + encLang
                        + "&_format=json&api_version=4&ctx=android&n=20";
                String jsonStr = executeHttpGet(url, 7000);
                if (jsonStr == null)
                    return emptyJsonArrayResponse();

                JSONArray arr = new JSONArray(jsonStr);
                JSONArray out = new JSONArray();
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject item = arr.getJSONObject(i);
                    JSONObject pl = new JSONObject();
                    pl.put("id", item.optString("id"));
                    pl.put("title", cleanHtml(item.optString("title")));
                    pl.put("subtitle", cleanHtml(item.optString("subtitle")));
                    pl.put("cover_url", fixCoverUrl(item.optString("image")));
                    pl.put("track_count",
                            item.optJSONObject("more_info") != null
                                    ? item.optJSONObject("more_info").optInt("song_count", 25)
                                    : 25);
                    out.put(pl);
                }

                byte[] b = out.toString().getBytes(StandardCharsets.UTF_8);
                Map<String, String> headers = new HashMap<>();
                headers.put("Access-Control-Allow-Origin", "*");
                return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                        new ByteArrayInputStream(b));
            } catch (Exception e) {
                Log.e(TAG, "Featured error", e);
                return emptyJsonArrayResponse();
            }
        }

        private WebResourceResponse handleOnlinePlaylist(String listId) {
            try {
                String url = "https://www.jiosaavn.com/api.php?__call=playlist.getDetails&listid=" + listId
                        + "&_format=json&api_version=4&ctx=android";
                String jsonStr = executeHttpGet(url, 8000);
                if (jsonStr == null)
                    return emptyJsonObjectResponse();

                JSONObject data = new JSONObject(jsonStr);
                JSONArray list = data.optJSONArray("list");
                JSONArray songsOut = new JSONArray();
                if (list != null) {
                    for (int i = 0; i < list.length(); i++) {
                        JSONObject song = formatSaavnSongJson(list.getJSONObject(i));
                        if (song != null)
                            songsOut.put(song);
                    }
                }

                JSONObject out = new JSONObject();
                out.put("id", listId);
                out.put("title", cleanHtml(data.optString("title", "Playlist")));
                out.put("subtitle", cleanHtml(data.optString("subtitle", "")));
                out.put("cover_url", fixCoverUrl(data.optString("image")));
                out.put("track_count", songsOut.length());
                out.put("songs", songsOut);

                byte[] b = out.toString().getBytes(StandardCharsets.UTF_8);
                Map<String, String> headers = new HashMap<>();
                headers.put("Access-Control-Allow-Origin", "*");
                return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                        new ByteArrayInputStream(b));
            } catch (Exception e) {
                Log.e(TAG, "Playlist detail error", e);
                return emptyJsonObjectResponse();
            }
        }

        /**
         * Universal Playlist Importer (Spotify, Apple Music, JioSaavn) for Android
         * standalone.
         */
        private static String cleanSearchTitle(String rawTitle) {
            if (rawTitle == null)
                return "";
            String s = rawTitle.replaceAll("[\\.]{2,}|…", "");
            s = s.replaceAll("(?i)\\(From\\s+[\"'][^\"']+[\"']\\)", "");
            s = s.replaceAll("(?i)-\\s*Remaster(ed)?(\\s*\\d+)?", "");
            s = s.replaceAll("(?i)\\(Original Motion Picture Soundtrack\\)", "");
            s = s.replaceAll("(?i)\\(Language:.*?\\)", "");
            s = s.replaceAll("(?i)\\(Official\\s*(Music\\s*)?(Video|Audio|Lyric\\s*Video)?\\)", "");
            s = s.replaceAll("(?i)\\[(Official\\s*)?(Music\\s*)?(Video|Audio|Lyric\\s*Video|HD|4K|HQ)?\\]", "");
            s = s.replaceAll("[\\s,\\-–—\\.]+$", "");
            return s.trim().isEmpty() ? rawTitle.trim() : s.trim();
        }

        private static String normalizeMusic(String s) {
            if (s == null)
                return "";
            return s.toLowerCase()
                    .replace("th", "d")
                    .replace("sh", "s")
                    .replace("aa", "a")
                    .replace("ee", "i")
                    .replace("oo", "u")
                    .replaceAll("[^a-z0-9 ]", "")
                    .trim();
        }

        private static String cleanAlbumName(String album) {
            if (album == null)
                return "";
            String alb = album.trim();
            alb = alb.replaceAll("[\\.]{2,}|…", "");
            alb = alb.replaceAll("(?i)\\(Original Motion Picture Soundtrack\\)", "");
            alb = alb.replaceAll("(?i)\\(Original Score\\)", "");
            alb = alb.replaceAll("(?i)\\(From [^)]+\\)", "");
            alb = alb.replaceAll("(?i)-\\s*(Single|EP|OST|Soundtrack|Remaster(ed)?(\\s*\\d+)?)", "");
            alb = alb.replaceAll("\\[.*?\\]|\\(.*?\\)", "");
            alb = alb.replaceAll("[\\s,\\-–—\\.]+$", "");
            return alb.trim();
        }

        private static double scoreSongCandidate(String targetTitle, String targetArtist, int targetDur,
                String targetAlbum, JSONObject cand) {
            String candTitle = cleanHtml(cand.optString("title", ""));
            String candTitleLower = candTitle.toLowerCase();
            String targetTitleLower = targetTitle.toLowerCase();

            // STRICT ANTI-MASHUP RULE: "i dont want song1 x song2 songs"
            boolean targetIsMashup = targetTitleLower.contains(" x ") || targetTitleLower.contains("mashup")
                    || targetTitleLower.contains("remix");
            if (!targetIsMashup) {
                if (candTitleLower.contains(" x ") || candTitleLower.contains("mashup") ||
                        candTitleLower.contains("remix") || candTitleLower.contains("lofi") ||
                        candTitleLower.contains("slowed") || candTitleLower.contains("reverb") ||
                        candTitleLower.contains("dj ") || candTitleLower.contains("cover")) {
                    return -100.0; // Strictly disqualify!
                }
            }

            String tNorm = normalizeMusic(targetTitle);
            String cNorm = normalizeMusic(candTitle);

            double score = 0;
            if (tNorm.equals(cNorm)) {
                score += 50.0;
            } else {
                String[] tWords = tNorm.split("\\s+");
                String[] cWords = cNorm.split("\\s+");
                boolean prefixWordsMatch = false;
                if (tWords.length > 0 && cWords.length >= tWords.length) {
                    prefixWordsMatch = true;
                    for (int w = 0; w < tWords.length; w++) {
                        if (!tWords[w].equals(cWords[w])) {
                            prefixWordsMatch = false;
                            break;
                        }
                    }
                }
                if (prefixWordsMatch) {
                    score += 35.0;
                } else {
                    int matchedWords = 0;
                    for (String w : tWords) {
                        if (w.length() >= 3) {
                            for (String cw : cWords) {
                                if (w.equals(cw)) {
                                    matchedWords++;
                                    break;
                                }
                            }
                        }
                    }
                    score += (matchedWords * 10.0);
                }
            }

            // Artist match
            String primaryArtist = targetArtist.split(",")[0].trim();
            String pNorm = normalizeMusic(primaryArtist);
            String candSubtitle = cleanHtml(cand.optString("subtitle", ""));
            JSONObject more = cand.optJSONObject("more_info");
            String candMusic = more != null ? more.optString("music", "") : "";
            String candSingers = more != null ? more.optString("singers", "") : "";
            String candPrimary = more != null ? more.optString("primary_artists", "") : "";
            String candAllArtists = (candSubtitle + " " + candMusic + " " + candSingers + " " + candPrimary).trim();
            String caNorm = normalizeMusic(candAllArtists);
            if (!pNorm.isEmpty() && !pNorm.equals("variousartists") && !pNorm.equals("various")
                    && !pNorm.equals("unknownartist")) {
                if (caNorm.contains(pNorm) || pNorm.contains(caNorm)) {
                    score += 25.0;
                } else {
                    String[] pWords = pNorm.split("\\s+");
                    boolean tokenMatched = false;
                    for (String pw : pWords) {
                        if (pw.length() >= 4 && caNorm.contains(pw)) {
                            tokenMatched = true;
                            break;
                        }
                    }
                    if (tokenMatched) {
                        score += 20.0;
                    } else if (pNorm.contains("balasubrahmanyam") && caNorm.contains("spb")) {
                        score += 25.0;
                    } else if (pNorm.contains("rahman")
                            && (caNorm.contains("arr") || candAllArtists.toLowerCase().contains("a.r."))) {
                        score += 25.0;
                    } else if (!caNorm.isEmpty() && pNorm.length() >= 4) {
                        score -= 15.0;
                    }
                }
            }

            // Duration match
            int candDur = 0;
            if (more != null) {
                try {
                    candDur = Integer.parseInt(more.optString("duration", "0"));
                } catch (Exception ignored) {
                }
            }
            if (targetDur > 0 && candDur > 0) {
                int diff = Math.abs(targetDur - candDur);
                if (diff <= 15)
                    score += 25.0;
                else if (diff <= 30)
                    score += 12.0;
                else if (diff > 60)
                    score -= 30.0;
            }

            // Second Confirmation: Album / Movie match verification (Ignore generic
            // playlist container names)
            String candAlbum = more != null ? more.optString("album", "") : cand.optString("album", "");
            String cleanTargetAlb = cleanAlbumName(targetAlbum);
            String cleanCandAlb = cleanAlbumName(candAlbum);
            boolean isGenericPlaylist = cleanTargetAlb.toLowerCase().contains("playlist") ||
                    cleanTargetAlb.equalsIgnoreCase("liked songs") ||
                    cleanTargetAlb.equalsIgnoreCase("favorites") ||
                    cleanTargetAlb.toLowerCase().contains("my songs") ||
                    cleanTargetAlb.equalsIgnoreCase("unknown album");
            if (!isGenericPlaylist && !cleanTargetAlb.isEmpty() && !cleanCandAlb.isEmpty()) {
                String tAlbNorm = normalizeMusic(cleanTargetAlb);
                String cAlbNorm = normalizeMusic(cleanCandAlb);
                if (!tAlbNorm.isEmpty() && !cAlbNorm.isEmpty()) {
                    if (tAlbNorm.equals(cAlbNorm)) {
                        score += 45.0; // Perfect movie confirmation!
                    } else if (tAlbNorm.contains(cAlbNorm) || cAlbNorm.contains(tAlbNorm)) {
                        score += 35.0; // Movie in soundtrack title
                    } else {
                        String[] tWords = tAlbNorm.split("\\s+");
                        boolean hasOverlap = false;
                        for (String w : tWords) {
                            if (w.length() > 2 && cAlbNorm.contains(w)) {
                                hasOverlap = true;
                                break;
                            }
                        }
                        if (hasOverlap) {
                            score += 25.0;
                        } else {
                            // If title already matched perfectly, don't completely discard the song
                            score -= 20.0;
                        }
                    }
                }
            }

            return score;
        }

        public JSONObject resolveSaavnSongAccurate(String rawTitle, String rawArtist, int targetDur, String targetAlbum,
                String fallbackPreview, String fallbackCover) {
            try {
                String cleanTitle = cleanSearchTitle(rawTitle);
                String primaryArtist = rawArtist.split(",")[0].replace("\u00a0", " ").trim();
                String cleanMovie = cleanAlbumName(targetAlbum);
                String cleanNormMovie = normalizeMusic(cleanMovie);
                String cleanNormTitle = normalizeMusic(cleanTitle);

                List<String> queryList = new ArrayList<>();
                // 1. Movie-targeted query: "{title} {movie}" for second confirmation
                if (!cleanMovie.isEmpty() && !cleanNormMovie.isEmpty() && !cleanNormTitle.contains(cleanNormMovie)
                        && !cleanNormMovie.contains(cleanNormTitle)) {
                    queryList.add(cleanTitle + " " + cleanMovie);
                }
                if (!primaryArtist.isEmpty()) {
                    queryList.add(cleanTitle + " " + primaryArtist);
                }
                queryList.add(cleanTitle);

                JSONObject bestCandidate = null;
                double bestScore = -10.0;

                for (String q : queryList) {
                    String encQ = URLEncoder.encode(q, "UTF-8");
                    String url = "https://www.jiosaavn.com/api.php?__call=search.getResults&q=" + encQ
                            + "&_format=json&api_version=4&ctx=android&n=5&p=1";
                    String resp = executeHttpGet(url, 4500);
                    if (resp != null && !resp.trim().isEmpty()) {
                        JSONObject obj = new JSONObject(resp.trim());
                        JSONArray results = obj.optJSONArray("results");
                        if (results != null && results.length() > 0) {
                            for (int i = 0; i < results.length(); i++) {
                                JSONObject item = results.getJSONObject(i);
                                double sc = scoreSongCandidate(cleanTitle, rawArtist, targetDur, targetAlbum, item);
                                if (sc > bestScore) {
                                    bestScore = sc;
                                    bestCandidate = item;
                                }
                            }
                            if (bestScore >= 40.0) {
                                break;
                            }
                        }
                    }
                }

                if (bestCandidate != null && bestScore >= 20.0) {
                    JSONObject formatted = formatSaavnSongJson(bestCandidate);
                    if (formatted != null && !formatted.optString("stream_url", "").isEmpty()) {
                        formatted.put("title", cleanHtml(rawTitle));
                        if (!rawArtist.isEmpty() && formatted.optString("artist", "").isEmpty()) {
                            formatted.put("artist", cleanHtml(rawArtist));
                        }
                        if (targetAlbum != null && !targetAlbum.isEmpty()) {
                            formatted.put("album", cleanHtml(targetAlbum));
                        }
                        if (fallbackCover != null && !fallbackCover.isEmpty() && !fallbackCover.startsWith("/")) {
                            formatted.put("cover_url", fallbackCover);
                        }
                        return formatted;
                    }
                }
            } catch (Exception e) {
                Log.e(TAG, "resolveSaavnSongAccurate error", e);
            }

            // ZERO-DROP GUARANTEE: Never drop a song! Return a full playable track object
            // at the exact slot
            try {
                String rawId = String.valueOf(Math.abs((rawTitle + rawArtist).hashCode()));
                int m = targetDur > 0 ? targetDur / 60 : 3;
                int s = targetDur > 0 ? targetDur % 60 : 30;
                String durStr = String.format("%d:%02d", m, s);

                JSONObject fallback = new JSONObject();
                fallback.put("id", "sp_" + rawId);
                fallback.put("raw_id", rawId);
                fallback.put("title", cleanHtml(rawTitle));
                fallback.put("artist", cleanHtml(!rawArtist.isEmpty() ? rawArtist : "Unknown Artist"));
                fallback.put("album",
                        targetAlbum != null && !targetAlbum.isEmpty() ? cleanHtml(targetAlbum) : "Spotify Playlist");
                fallback.put("duration", durStr);
                fallback.put("duration_seconds", targetDur > 0 ? targetDur : 210);
                fallback.put("cover_url", fallbackCover != null && !fallbackCover.isEmpty() ? fallbackCover
                        : "https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=500&auto=format&fit=crop&q=80");
                fallback.put("stream_url", "/api/resolve/audio?title=" + URLEncoder.encode(rawTitle, "UTF-8")
                        + "&artist=" + URLEncoder.encode(rawArtist, "UTF-8") + "&redirect=true");
                fallback.put("source", "spotify_import");
                fallback.put("badge", "Studio 320k");
                fallback.put("has_320kbps", true);
                fallback.put("has_lyrics", false);
                return fallback;
            } catch (Exception ignored) {
                return null;
            }
        }

        /**
         * Universal Playlist Importer (Spotify, Apple Music, JioSaavn, YouTube Music)
         * for Android standalone.
         * Supports Playlists, Albums, Single Tracks, and Short Links (spotify.link,
         * youtu.be, etc.).
         */
        private WebResourceResponse handlePlaylistImport(String playlistUrl) {
            try {
                String cleanUrl = unshortenUrl(playlistUrl != null ? playlistUrl.trim() : "");
                if (cleanUrl.isEmpty()) {
                    return jsonResponse("{\"error\":\"Empty URL\"}".getBytes(StandardCharsets.UTF_8));
                }

                // Priority 1: If Python backend server is reachable, delegate to server.py
                // This eliminates split-brain scrapers and ensures 100% feature parity with
                // yt-dlp & Apple/Spotify parsers
                try {
                    String serverUrl = MainActivity.this.getServerUrl();
                    String proxyUrl = serverUrl + "/api/playlist/import?url=" + URLEncoder.encode(cleanUrl, "UTF-8");
                    String sResp = executeHttpGet(proxyUrl, 8000);
                    if (sResp != null && sResp.startsWith("{") && !sResp.contains("\"error\"")
                            && !sResp.contains("\"detail\"")) {
                        return jsonResponse(sResp.getBytes(StandardCharsets.UTF_8));
                    }
                } catch (Exception ignored) {
                }

                // 1. JioSaavn numeric ID or web URL (Playlists, Albums, Songs)
                Matcher saavnIdMatch = Pattern.compile("(\\d{6,})").matcher(cleanUrl);
                if (cleanUrl.contains("jiosaavn.com") && saavnIdMatch.find()) {
                    String listId = saavnIdMatch.group(1);
                    if (!listId.isEmpty()) {
                        return handleOnlinePlaylist(listId);
                    }
                }

                String lastSeg = cleanUrl.split("\\?")[0].replaceAll("/+$", "");
                int lastSlash = lastSeg.lastIndexOf('/');
                String saavnToken = lastSlash != -1 ? lastSeg.substring(lastSlash + 1) : lastSeg;
                if (cleanUrl.contains("jiosaavn.com") && saavnToken != null && saavnToken.length() >= 5
                        && !saavnToken.matches("\\d+")) {
                    String token = saavnToken;
                    String[] types = new String[] { "song", "playlist", "album" };
                    for (String tType : types) {
                        String tUrl = "https://www.jiosaavn.com/api.php?__call=webapi.get&token="
                                + URLEncoder.encode(token, "UTF-8") + "&type=" + tType + "&_format=json&ctx=android";
                        String tJson = executeHttpGet(tUrl, 10000);
                        if (tJson != null && tJson.startsWith("{")) {
                            JSONObject tData = new JSONObject(tJson);
                            JSONArray rawList = tData.optJSONArray("list");
                            if (rawList == null)
                                rawList = tData.optJSONArray("songs");
                            if (rawList == null && tType.equals("song")) {
                                if (tData.has("song")) {
                                    rawList = new JSONArray();
                                    rawList.put(tData);
                                } else {
                                    rawList = new JSONArray();
                                    Iterator<String> it = tData.keys();
                                    while (it.hasNext()) {
                                        String k = it.next();
                                        JSONObject v = tData.optJSONObject(k);
                                        if (v != null && (v.has("song") || v.has("title"))) {
                                            rawList.put(v);
                                        }
                                    }
                                    if (rawList.length() == 0)
                                        rawList = null;
                                }
                            }
                            if (rawList != null && rawList.length() > 0) {
                                JSONArray songs = new JSONArray();
                                for (int si = 0; si < rawList.length(); si++) {
                                    JSONObject formatted = formatSaavnSongJson(rawList.getJSONObject(si));
                                    if (formatted != null)
                                        songs.put(formatted);
                                }
                                JSONObject firstItem = rawList.getJSONObject(0);
                                String plName = cleanHtml(tData.optString("title", tData.optString("name", firstItem
                                        .optString("song", firstItem.optString("title", "JioSaavn Playlist")))));
                                String plCover = fixCoverUrl(
                                        tData.optString("image", firstItem.optString("image", "")));
                                JSONObject out = new JSONObject();
                                out.put("success", true);
                                out.put("source_platform", "JioSaavn");
                                out.put("id", "custom_pl_" + System.currentTimeMillis());
                                out.put("name", plName);
                                out.put("description", "Imported from JioSaavn (" + songs.length() + " songs)");
                                out.put("cover_url", plCover);
                                out.put("created_at", System.currentTimeMillis());
                                out.put("track_count", songs.length());
                                out.put("songs", songs);
                                return jsonResponse(out.toString().getBytes(StandardCharsets.UTF_8));
                            }
                        }
                    }
                }

                // 2. Spotify Playlist, Album, or Single Track
                Matcher spMatch = Pattern.compile("spotify\\.com/(?:embed/)?(playlist|album|track)/([a-zA-Z0-9]+)")
                        .matcher(cleanUrl);
                if (spMatch.find()) {
                    String entityType = spMatch.group(1);
                    String entityId = spMatch.group(2);

                    // Extract exact album/movie names & cover images from initialState for
                    // playlists/albums
                    final Map<String, String[]> metaMap = new HashMap<>(); // key -> [albumName, coverUrl]
                    if (entityType.equals("playlist") || entityType.equals("album")) {
                        try {
                            String pageUrl = "https://open.spotify.com/" + entityType + "/" + entityId;
                            String pageHtml = executeHttpGet(pageUrl,
                                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36", 8000);
                            if (pageHtml != null && !pageHtml.isEmpty()) {
                                Matcher mInit = Pattern.compile("<script id=\"initialState\"[^>]*>(.*?)</script>")
                                        .matcher(pageHtml);
                                if (mInit.find()) {
                                    String rawState = mInit.group(1).trim();
                                    JSONObject dState;
                                    try {
                                        dState = new JSONObject(rawState);
                                    } catch (Exception ex) {
                                        byte[] decoded = Base64.decode(rawState, Base64.DEFAULT);
                                        dState = new JSONObject(new String(decoded, StandardCharsets.UTF_8));
                                    }
                                    JSONObject entities = dState.optJSONObject("entities");
                                    if (entities != null) {
                                        JSONObject itemsObj = entities.optJSONObject("items");
                                        if (itemsObj != null) {
                                            Iterator<String> keys = itemsObj.keys();
                                            if (keys.hasNext()) {
                                                JSONObject plObj = itemsObj.optJSONObject(keys.next());
                                                if (plObj != null) {
                                                    JSONObject contentObj = plObj.optJSONObject("content");
                                                    if (contentObj != null) {
                                                        JSONArray stateItems = contentObj.optJSONArray("items");
                                                        if (stateItems != null) {
                                                            for (int si = 0; si < stateItems.length(); si++) {
                                                                JSONObject itWrapper = stateItems.getJSONObject(si);
                                                                JSONObject itV2 = itWrapper.optJSONObject("itemV2");
                                                                JSONObject itData = itV2 != null
                                                                        ? itV2.optJSONObject("data")
                                                                        : null;
                                                                if (itData != null) {
                                                                    String tName = itData.optString("name", "");
                                                                    String tUri = itData.optString("uri", "");
                                                                    JSONObject albObj = itData
                                                                            .optJSONObject("albumOfTrack");
                                                                    String albName = albObj != null
                                                                            ? albObj.optString("name", "")
                                                                            : "";
                                                                    String covUrl = "";
                                                                    if (albObj != null && albObj
                                                                            .optJSONObject("coverArt") != null) {
                                                                        JSONArray sources = albObj
                                                                                .optJSONObject("coverArt")
                                                                                .optJSONArray("sources");
                                                                        if (sources != null && sources.length() > 0) {
                                                                            covUrl = sources.getJSONObject(0)
                                                                                    .optString("url", "");
                                                                        }
                                                                    }
                                                                    if (!tName.isEmpty()) {
                                                                        String[] metaVal = new String[] { albName,
                                                                                covUrl };
                                                                        if (!tUri.isEmpty())
                                                                            metaMap.put(tUri, metaVal);
                                                                        String normK = normalizeMusic(tName);
                                                                        if (!normK.isEmpty())
                                                                            metaMap.put(normK, metaVal);
                                                                    }
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        } catch (Exception ex) {
                            Log.e(TAG, "Spotify initialState extraction error", ex);
                        }
                    }

                    String embedUrl = "https://open.spotify.com/embed/" + entityType + "/" + entityId;
                    String html = executeHttpGet(embedUrl, 10000);
                    if (html != null && !html.isEmpty()) {
                        Matcher mData = Pattern
                                .compile("<script id=\"__NEXT_DATA__\" type=\"application/json\">(.*?)</script>")
                                .matcher(html);
                        if (mData.find()) {
                            JSONObject root = new JSONObject(mData.group(1));
                            JSONObject entity = root.optJSONObject("props").optJSONObject("pageProps")
                                    .optJSONObject("state").optJSONObject("data").optJSONObject("entity");
                            String name = entity.optString("name", "Spotify Music");
                            String desc = entity.optString("description", "Imported from Spotify");
                            String cover = "";
                            JSONArray images = entity.optJSONObject("visualIdentity") != null
                                    ? entity.optJSONObject("visualIdentity").optJSONArray("image")
                                    : null;
                            if (images != null && images.length() > 0)
                                cover = images.getJSONObject(0).optString("url");

                            // Case A: Single Track
                            if (entityType.equals("track")) {
                                String songTitle = entity.optString("name", "");
                                JSONArray artistsArr = entity.optJSONArray("artists");
                                StringBuilder sb = new StringBuilder();
                                if (artistsArr != null) {
                                    for (int ai = 0; ai < artistsArr.length(); ai++) {
                                        if (sb.length() > 0)
                                            sb.append(", ");
                                        sb.append(artistsArr.getJSONObject(ai).optString("name", ""));
                                    }
                                }
                                String artistName = sb.toString();
                                int durSeconds = (int) Math.round((double) entity.optLong("duration", 0) / 1000.0);
                                String preview = "";
                                JSONObject previewObj = entity.optJSONObject("audioPreview");
                                if (previewObj != null)
                                    preview = previewObj.optString("url", "");
                                JSONObject songObj = resolveSaavnSongAccurate(songTitle, artistName, durSeconds, "",
                                        preview, cover);
                                JSONArray resolvedSongs = new JSONArray();
                                if (songObj != null)
                                    resolvedSongs.put(songObj);

                                JSONObject out = new JSONObject();
                                out.put("success", true);
                                out.put("source_platform", "Spotify");
                                out.put("id", "custom_pl_" + System.currentTimeMillis());
                                out.put("name", songTitle);
                                out.put("description", "Single by " + artistName);
                                out.put("cover_url", cover);
                                out.put("created_at", System.currentTimeMillis());
                                out.put("track_count", resolvedSongs.length());
                                out.put("songs", resolvedSongs);
                                return jsonResponse(out.toString().getBytes(StandardCharsets.UTF_8));
                            }

                            // Case B: Playlist or Album
                            JSONArray trackList = entity.optJSONArray("trackList");
                            JSONArray resolvedSongs = new JSONArray();
                            if (trackList != null && trackList.length() > 0) {
                                int totalTracks = trackList.length();
                                final JSONObject[] songSlots = new JSONObject[totalTracks];
                                ExecutorService pool = Executors.newFixedThreadPool(8);
                                List<Future<?>> futures = new ArrayList<>();
                                final String finalCover = cover;

                                for (int i = 0; i < totalTracks; i++) {
                                    final int idx = i;
                                    final JSONObject t = trackList.getJSONObject(i);
                                    futures.add(pool.submit(() -> {
                                        try {
                                            String songTitle = t.optString("title", "");
                                            String artistName = t.optString("subtitle", "").replace("\u00a0", " ")
                                                    .trim();
                                            int durSeconds = (int) Math
                                                    .round((double) t.optLong("duration", 0) / 1000.0);
                                            String preview = "";
                                            JSONObject previewObj = t.optJSONObject("audioPreview");
                                            if (previewObj != null)
                                                preview = previewObj.optString("url", "");

                                            String uri = t.optString("uri", "");
                                            String normK = normalizeMusic(songTitle);
                                            String[] meta = metaMap.get(uri);
                                            if (meta == null)
                                                meta = metaMap.get(normK);
                                            String alb = meta != null && meta[0] != null ? meta[0] : "";
                                            String trkCover = meta != null && meta[1] != null && !meta[1].isEmpty()
                                                    ? meta[1]
                                                    : finalCover;

                                            songSlots[idx] = resolveSaavnSongAccurate(songTitle, artistName, durSeconds,
                                                    alb, preview, trkCover);
                                        } catch (Exception err) {
                                            Log.e(TAG, "Song resolve error at " + idx, err);
                                        }
                                    }));
                                }

                                for (Future<?> f : futures) {
                                    try {
                                        f.get(10, TimeUnit.SECONDS);
                                    } catch (Exception ignored) {
                                    }
                                }
                                pool.shutdown();

                                // Place all songs in exact slot order (100% same sequence as Spotify)
                                for (int i = 0; i < totalTracks; i++) {
                                    if (songSlots[i] != null) {
                                        resolvedSongs.put(songSlots[i]);
                                    }
                                }
                            }

                            JSONObject out = new JSONObject();
                            out.put("success", true);
                            out.put("source_platform", "Spotify");
                            out.put("id", "custom_pl_" + System.currentTimeMillis());
                            out.put("name", name);
                            out.put("description", desc);
                            out.put("cover_url",
                                    cover.isEmpty() && resolvedSongs.length() > 0
                                            ? resolvedSongs.getJSONObject(0).optString("cover_url")
                                            : cover);
                            out.put("created_at", System.currentTimeMillis());
                            out.put("track_count", resolvedSongs.length());
                            out.put("songs", resolvedSongs);
                            return jsonResponse(out.toString().getBytes(StandardCharsets.UTF_8));
                        }
                    }
                }

                // 3. Apple Music Playlist, Album, or Single Song
                if (cleanUrl.contains("music.apple.com")) {
                    String html = executeHttpGet(cleanUrl, 10000);
                    if (html != null && !html.isEmpty()) {
                        Matcher mServer = Pattern.compile("id=\"serialized-server-data\"[^>]*>(.*?)</script>")
                                .matcher(html);
                        if (mServer.find()) {
                            JSONObject root = new JSONObject(mServer.group(1));
                            JSONArray dataArr = root.optJSONArray("data");
                            if (dataArr != null && dataArr.length() > 0) {
                                JSONArray sections = dataArr.getJSONObject(0).optJSONObject("data")
                                        .optJSONArray("sections");
                                JSONArray rawItems = new JSONArray();
                                String plName = "Apple Music Playlist";
                                if (sections != null) {
                                    for (int s = 0; s < sections.length(); s++) {
                                        JSONArray items = sections.getJSONObject(s).optJSONArray("items");
                                        if (items != null) {
                                            for (int k = 0; k < items.length(); k++) {
                                                JSONObject it = items.getJSONObject(k);
                                                String songTitle = it.optString("title", "");
                                                String artistName = it.optString("artistName", "");
                                                if (!songTitle.isEmpty() && !artistName.isEmpty()) {
                                                    rawItems.put(it);
                                                } else if (!songTitle.isEmpty() && artistName.isEmpty()
                                                        && plName.equals("Apple Music Playlist")) {
                                                    plName = songTitle;
                                                }
                                            }
                                        }
                                    }
                                }

                                JSONArray resolvedSongs = new JSONArray();
                                if (rawItems.length() > 0) {
                                    final JSONObject[] songSlots = new JSONObject[rawItems.length()];
                                    ExecutorService pool = Executors.newFixedThreadPool(8);
                                    List<Future<?>> futures = new ArrayList<>();

                                    for (int i = 0; i < rawItems.length(); i++) {
                                        final int idx = i;
                                        final JSONObject it = rawItems.getJSONObject(i);
                                        futures.add(pool.submit(() -> {
                                            String songTitle = it.optString("title", "");
                                            String artistName = it.optString("artistName", "");
                                            String alb = "";
                                            JSONArray tLinks = it.optJSONArray("tertiaryLinks");
                                            if (tLinks == null)
                                                tLinks = it.optJSONArray("tertiaryTitleLinks");
                                            if (tLinks != null && tLinks.length() > 0
                                                    && tLinks.optJSONObject(0) != null) {
                                                alb = tLinks.optJSONObject(0).optString("title", "");
                                            }
                                            String art = "";
                                            JSONObject artObj = it.optJSONObject("artwork");
                                            if (artObj != null && artObj.optJSONObject("dictionary") != null) {
                                                art = artObj.optJSONObject("dictionary").optString("url", "");
                                                if (!art.isEmpty()) {
                                                    art = art.replace("{w}", "300").replace("{h}", "300").replace("{f}",
                                                            "jpg");
                                                }
                                            }
                                            songSlots[idx] = resolveSaavnSongAccurate(songTitle, artistName, 0, alb, "",
                                                    art);
                                        }));
                                    }

                                    for (Future<?> f : futures) {
                                        try {
                                            f.get(10, TimeUnit.SECONDS);
                                        } catch (Exception ignored) {
                                        }
                                    }
                                    pool.shutdown();

                                    for (int i = 0; i < songSlots.length; i++) {
                                        if (songSlots[i] != null) {
                                            resolvedSongs.put(songSlots[i]);
                                        }
                                    }
                                }

                                JSONObject out = new JSONObject();
                                out.put("success", true);
                                out.put("source_platform", "Apple Music");
                                out.put("id", "custom_pl_" + System.currentTimeMillis());
                                out.put("name", plName);
                                out.put("description", "Imported from Apple Music");
                                out.put("cover_url",
                                        resolvedSongs.length() > 0
                                                ? resolvedSongs.getJSONObject(0).optString("cover_url")
                                                : "");
                                out.put("created_at", System.currentTimeMillis());
                                out.put("track_count", resolvedSongs.length());
                                out.put("songs", resolvedSongs);
                                return jsonResponse(out.toString().getBytes(StandardCharsets.UTF_8));
                            }
                        }
                    }
                }

                // 4. YouTube & YouTube Music Playlists & Single Videos
                if (cleanUrl.contains("youtube.com") || cleanUrl.contains("youtu.be")) {
                    // Check if playlist URL (list=...)
                    Matcher ytPlMatch = Pattern.compile("(?:list=)([a-zA-Z0-9_-]+)").matcher(cleanUrl);
                    if (ytPlMatch.find()) {
                        String listId = ytPlMatch.group(1);
                        String ytPageUrl = "https://www.youtube.com/playlist?list=" + listId;
                        String ytHtml = executeHttpGet(ytPageUrl,
                                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36", 12000);
                        if (ytHtml != null && !ytHtml.isEmpty()) {
                            Matcher mInit = Pattern.compile("var ytInitialData = (\\{.*?\\});</script>")
                                    .matcher(ytHtml);
                            if (mInit.find()) {
                                JSONObject root = new JSONObject(mInit.group(1));
                                String plTitle = "YouTube Playlist";
                                JSONObject metaObj = root.optJSONObject("metadata");
                                if (metaObj != null && metaObj.optJSONObject("playlistMetadataRenderer") != null) {
                                    plTitle = metaObj.optJSONObject("playlistMetadataRenderer").optString("title",
                                            plTitle);
                                }
                                List<String[]> rawYtTracks = new ArrayList<>(); // [title, artist]
                                try {
                                    JSONObject contents = root.optJSONObject("contents");
                                    if (contents != null
                                            && contents.optJSONObject("twoColumnBrowseResultsRenderer") != null) {
                                        JSONArray tabs = contents.optJSONObject("twoColumnBrowseResultsRenderer")
                                                .optJSONArray("tabs");
                                        if (tabs != null && tabs.length() > 0) {
                                            JSONObject tabRenderer = tabs.getJSONObject(0).optJSONObject("tabRenderer");
                                            if (tabRenderer != null && tabRenderer.optJSONObject("content") != null) {
                                                JSONArray sectionList = tabRenderer.optJSONObject("content")
                                                        .optJSONObject("sectionListRenderer").optJSONArray("contents");
                                                if (sectionList != null && sectionList.length() > 0) {
                                                    JSONArray itemSections = sectionList.getJSONObject(0)
                                                            .optJSONObject("itemSectionRenderer")
                                                            .optJSONArray("contents");
                                                    if (itemSections != null) {
                                                        for (int k = 0; k < itemSections.length(); k++) {
                                                            JSONObject itObj = itemSections.getJSONObject(k);
                                                            if (itObj.has("lockupViewModel")) {
                                                                JSONObject meta = itObj.optJSONObject("lockupViewModel")
                                                                        .optJSONObject("metadata")
                                                                        .optJSONObject("lockupMetadataViewModel");
                                                                if (meta != null
                                                                        && meta.optJSONObject("title") != null) {
                                                                    String songTitle = meta.optJSONObject("title")
                                                                            .optString("content", "");
                                                                    if (!songTitle.isEmpty()) {
                                                                        rawYtTracks.add(new String[] { songTitle, "" });
                                                                    }
                                                                }
                                                            } else if (itObj.has("playlistVideoRenderer")) {
                                                                JSONObject pvr = itObj
                                                                        .optJSONObject("playlistVideoRenderer");
                                                                String songTitle = pvr.optJSONObject("title")
                                                                        .optJSONArray("runs").getJSONObject(0)
                                                                        .optString("text", "");
                                                                String artName = "";
                                                                if (pvr.optJSONObject("shortBylineText") != null
                                                                        && pvr.optJSONObject("shortBylineText")
                                                                                .optJSONArray("runs") != null) {
                                                                    artName = pvr.optJSONObject("shortBylineText")
                                                                            .optJSONArray("runs").getJSONObject(0)
                                                                            .optString("text", "");
                                                                }
                                                                if (!songTitle.isEmpty()) {
                                                                    rawYtTracks
                                                                            .add(new String[] { songTitle, artName });
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                } catch (Exception ex) {
                                    Log.e(TAG, "YouTube parse error", ex);
                                }

                                if (!rawYtTracks.isEmpty()) {
                                    int totalTracks = Math.min(rawYtTracks.size(), 100);
                                    final JSONObject[] songSlots = new JSONObject[totalTracks];
                                    ExecutorService pool = Executors.newFixedThreadPool(8);
                                    List<Future<?>> futures = new ArrayList<>();
                                    for (int i = 0; i < totalTracks; i++) {
                                        final int idx = i;
                                        final String[] pair = rawYtTracks.get(i);
                                        futures.add(pool.submit(() -> {
                                            songSlots[idx] = resolveSaavnSongAccurate(pair[0], pair[1], 0, "", "", "");
                                        }));
                                    }
                                    for (Future<?> f : futures) {
                                        try {
                                            f.get(10, TimeUnit.SECONDS);
                                        } catch (Exception ignored) {
                                        }
                                    }
                                    pool.shutdown();

                                    JSONArray resolvedSongs = new JSONArray();
                                    for (int i = 0; i < totalTracks; i++) {
                                        if (songSlots[i] != null)
                                            resolvedSongs.put(songSlots[i]);
                                    }
                                    JSONObject out = new JSONObject();
                                    out.put("success", true);
                                    out.put("source_platform", "YouTube Music");
                                    out.put("id", "custom_pl_" + System.currentTimeMillis());
                                    out.put("name", plTitle);
                                    out.put("description",
                                            "Imported from YouTube Music (" + resolvedSongs.length() + " songs)");
                                    out.put("cover_url",
                                            resolvedSongs.length() > 0
                                                    ? resolvedSongs.getJSONObject(0).optString("cover_url")
                                                    : "");
                                    out.put("created_at", System.currentTimeMillis());
                                    out.put("track_count", resolvedSongs.length());
                                    out.put("songs", resolvedSongs);
                                    return jsonResponse(out.toString().getBytes(StandardCharsets.UTF_8));
                                }
                            }
                        }
                    }

                    // Single YouTube Video (e.g. watch?v=... or youtu.be/...)
                    Matcher vMatch = Pattern.compile("(?:v=|youtu\\.be/)([a-zA-Z0-9_-]{11})").matcher(cleanUrl);
                    if (vMatch.find()) {
                        String vidId = vMatch.group(1);
                        String oembedUrl = "https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=" + vidId
                                + "&format=json";
                        String oeJson = executeHttpGet(oembedUrl, 8000);
                        if (oeJson != null && oeJson.startsWith("{")) {
                            JSONObject oe = new JSONObject(oeJson);
                            String songTitle = oe.optString("title", "YouTube Track");
                            String author = oe.optString("author_name", "");
                            String thumb = oe.optString("thumbnail_url", "");
                            JSONObject songObj = resolveSaavnSongAccurate(songTitle, author, 0, "", "", thumb);
                            JSONArray resolvedSongs = new JSONArray();
                            if (songObj != null)
                                resolvedSongs.put(songObj);

                            JSONObject out = new JSONObject();
                            out.put("success", true);
                            out.put("source_platform", "YouTube Music");
                            out.put("id", "custom_pl_" + System.currentTimeMillis());
                            out.put("name", songTitle);
                            out.put("description", "Single by " + author);
                            out.put("cover_url", thumb);
                            out.put("created_at", System.currentTimeMillis());
                            out.put("track_count", resolvedSongs.length());
                            out.put("songs", resolvedSongs);
                            return jsonResponse(out.toString().getBytes(StandardCharsets.UTF_8));
                        }
                    }
                }

                return jsonResponse("{\"error\":\"Could not parse playlist URL\"}".getBytes(StandardCharsets.UTF_8));
            } catch (Exception e) {
                Log.e(TAG, "PlaylistImport error", e);
                return jsonResponse("{\"error\":\"Import failed\"}".getBytes(StandardCharsets.UTF_8));
            }
        }

        private String unshortenUrl(String url) {
            String clean = (url != null ? url.trim() : "").replaceAll("[\\.\\,\\s;:]+$", "");
            if (clean.contains("spotify.link") || clean.contains("spoti.fi") || clean.contains("apple.co")
                    || clean.contains("youtu.be") || clean.contains("t.co") || clean.contains("bit.ly")
                    || clean.contains("tinyurl.com") || clean.contains("link.tospotify.com")) {
                try {
                    String current = clean;
                    for (int i = 0; i < 5; i++) {
                        java.net.HttpURLConnection conn = (java.net.HttpURLConnection) new java.net.URL(current)
                                .openConnection();
                        conn.setInstanceFollowRedirects(false);
                        conn.setConnectTimeout(6000);
                        conn.setReadTimeout(6000);
                        conn.setRequestProperty("User-Agent",
                                "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15");
                        int code = conn.getResponseCode();
                        if (code >= 300 && code < 400) {
                            String loc = conn.getHeaderField("Location");
                            if (loc != null && !loc.isEmpty()) {
                                current = loc.startsWith("http") ? loc
                                        : new java.net.URL(new java.net.URL(current), loc).toString();
                                continue;
                            }
                        }
                        break;
                    }
                    clean = current;
                } catch (Exception ignored) {
                }
            }
            // Strip tracking params like ?si=... or &si=...
            clean = clean.replaceAll("([?&])(si|utm_[a-zA-Z0-9_-]+|feature|context)=[^&#]*", "$1")
                    .replace("?&", "?")
                    .replaceAll("[?&]+$", "");
            return clean;
        }

        private WebResourceResponse handleOnlineLyrics(String track, String artist) {
            try {
                JSONObject out = new JSONObject();
                out.put("synced", false);
                out.put("lines", new JSONArray());

                String cleanTrack = (track != null ? track : "")
                        .replaceAll("(?i)\\s*\\([^)]*\\)", "")
                        .replaceAll("(?i)\\s*\\[[^]]*\\]", "")
                        .replaceAll("(?i)\\s*feat\\..*", "")
                        .replaceAll("(?i)\\s*ft\\..*", "")
                        .trim();
                String cleanArtist = (artist != null ? artist : "").split(",")[0].trim();
                String query = (cleanTrack + " " + cleanArtist).trim();
                if (query.isEmpty()) {
                    query = (track != null ? track : "").trim();
                }

                boolean found = false;

                // 1. Try LRCLib /api/get (Direct track/artist lookup - fastest & accurate)
                if (!cleanTrack.isEmpty() && !cleanArtist.isEmpty()) {
                    try {
                        String getUrl = "https://lrclib.net/api/get?track_name="
                                + URLEncoder.encode(cleanTrack, "UTF-8")
                                + "&artist_name=" + URLEncoder.encode(cleanArtist, "UTF-8");
                        String getJson = executeHttpGet(getUrl, 3500);
                        if (getJson != null && getJson.startsWith("{")) {
                            JSONObject obj = new JSONObject(getJson);
                            String synced = obj.optString("syncedLyrics", "");
                            String plain = obj.optString("plainLyrics", "");

                            if (!synced.isEmpty()) {
                                JSONArray lines = parseLrcLines(synced);
                                if (lines.length() > 0) {
                                    out.put("synced", true);
                                    out.put("lines", lines);
                                    found = true;
                                }
                            }
                            if (!found && !plain.isEmpty()) {
                                JSONArray lines = parsePlainLines(plain);
                                if (lines.length() > 0) {
                                    out.put("synced", false);
                                    out.put("lines", lines);
                                    found = true;
                                }
                            }
                        }
                    } catch (Exception ignored) {
                    }
                }

                // 2. Try LRCLib /api/search if not found
                if (!found && !query.isEmpty()) {
                    try {
                        String url = "https://lrclib.net/api/search?q=" + URLEncoder.encode(query, "UTF-8");
                        String jsonStr = executeHttpGet(url, 4000);
                        if (jsonStr != null && jsonStr.startsWith("[")) {
                            JSONArray data = new JSONArray(jsonStr);
                            for (int i = 0; i < data.length(); i++) {
                                JSONObject item = data.getJSONObject(i);
                                String synced = item.optString("syncedLyrics", "");
                                if (!synced.isEmpty()) {
                                    JSONArray lines = parseLrcLines(synced);
                                    if (lines.length() > 0) {
                                        out.put("synced", true);
                                        out.put("lines", lines);
                                        found = true;
                                        break;
                                    }
                                }
                            }
                            if (!found && data.length() > 0) {
                                for (int i = 0; i < data.length(); i++) {
                                    JSONObject item = data.getJSONObject(i);
                                    String plain = item.optString("plainLyrics", "");
                                    if (!plain.isEmpty()) {
                                        JSONArray lines = parsePlainLines(plain);
                                        if (lines.length() > 0) {
                                            out.put("synced", false);
                                            out.put("lines", lines);
                                            found = true;
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    } catch (Exception ignored) {
                    }
                }

                // 3. Fallback: Official JioSaavn Regional Lyrics API (Tamil, Hindi, Telugu,
                // Punjabi, Malayalam, etc.)
                if (!found && !query.isEmpty()) {
                    try {
                        String saavnSearchUrl = "https://www.jiosaavn.com/api.php?__call=search.getResults&q="
                                + URLEncoder.encode(query, "UTF-8")
                                + "&_format=json&api_version=4&ctx=android&n=5&p=1";
                        String saavnSearchJson = executeHttpGet(saavnSearchUrl, 4500);
                        if (saavnSearchJson != null && saavnSearchJson.contains("results")) {
                            JSONObject saavnData = new JSONObject(saavnSearchJson);
                            JSONArray results = saavnData.optJSONArray("results");
                            if (results != null) {
                                for (int i = 0; i < results.length(); i++) {
                                    JSONObject song = results.getJSONObject(i);
                                    JSONObject moreInfo = song.optJSONObject("more_info");
                                    if (moreInfo != null && "true".equalsIgnoreCase(moreInfo.optString("has_lyrics"))) {
                                        String lyricsId = song.optString("id");
                                        if (!lyricsId.isEmpty()) {
                                            String saavnLyricsUrl = "https://www.jiosaavn.com/api.php?__call=lyrics.getLyrics&lyrics_id="
                                                    + URLEncoder.encode(lyricsId, "UTF-8")
                                                    + "&ctx=web6dot0&_format=json&_marker=0";
                                            String lyricsJson = executeHttpGet(saavnLyricsUrl, 4500);
                                            if (lyricsJson != null && lyricsJson.contains("lyrics")) {
                                                JSONObject lObj = new JSONObject(lyricsJson);
                                                String rawLyrics = lObj.optString("lyrics", "");
                                                if (!rawLyrics.isEmpty()) {
                                                    String cleanLyrics = rawLyrics.replaceAll("(?i)<br\\s*/?>", "\n")
                                                            .replaceAll("&amp;", "&")
                                                            .replaceAll("&quot;", "\"")
                                                            .replaceAll("&#039;", "'")
                                                            .replaceAll("&lt;", "<")
                                                            .replaceAll("&gt;", ">")
                                                            .replaceAll("<[^>]*>", "");
                                                    JSONArray lines = parsePlainLines(cleanLyrics);
                                                    if (lines.length() > 0) {
                                                        out.put("synced", false);
                                                        out.put("lines", lines);
                                                        found = true;
                                                        break;
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    } catch (Exception e) {
                        Log.e(TAG, "JioSaavn lyrics fallback error", e);
                    }
                }

                byte[] b = out.toString().getBytes(StandardCharsets.UTF_8);
                Map<String, String> headers = new HashMap<>();
                headers.put("Access-Control-Allow-Origin", "*");
                return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                        new ByteArrayInputStream(b));
            } catch (Exception e) {
                Log.e(TAG, "Lyrics error", e);
                return emptyJsonObjectResponse();
            }
        }

        private JSONArray parseLrcLines(String lrc) {
            JSONArray lines = new JSONArray();
            if (lrc == null)
                return lines;
            String[] rawLines = lrc.split("\n");
            for (String rl : rawLines) {
                rl = rl.trim();
                if (rl.startsWith("[") && rl.contains("]")) {
                    int closeIdx = rl.indexOf(']');
                    String timePart = rl.substring(1, closeIdx);
                    String text = rl.substring(closeIdx + 1).trim();
                    try {
                        String[] parts = timePart.split(":");
                        double sec = Double.parseDouble(parts[0]) * 60 + Double.parseDouble(parts[1]);
                        JSONObject lineObj = new JSONObject();
                        lineObj.put("time", sec);
                        lineObj.put("text", text);
                        lines.put(lineObj);
                    } catch (Exception ignored) {
                    }
                }
            }
            return lines;
        }

        private JSONArray parsePlainLines(String plain) {
            JSONArray lines = new JSONArray();
            if (plain == null)
                return lines;
            String[] rawLines = plain.split("\n");
            for (String rl : rawLines) {
                rl = rl.trim();
                if (!rl.isEmpty()) {
                    try {
                        JSONObject lineObj = new JSONObject();
                        lineObj.put("time", -1);
                        lineObj.put("text", rl);
                        lines.put(lineObj);
                    } catch (Exception ignored) {
                    }
                }
            }
            return lines;
        }

        private WebResourceResponse serveAudioStream(File file, Map<String, String> requestHeaders) {
            if (file == null || !file.exists())
                return null;
            RandomAccessFile raf = null;
            try {
                long totalLength = file.length();
                String rangeHeader = null;
                if (requestHeaders != null) {
                    for (Map.Entry<String, String> entry : requestHeaders.entrySet()) {
                        if ("range".equalsIgnoreCase(entry.getKey())) {
                            rangeHeader = entry.getValue();
                            break;
                        }
                    }
                }

                long start = 0;
                long end = totalLength - 1;
                boolean isRange = false;

                if (rangeHeader != null && rangeHeader.startsWith("bytes=") && totalLength > 0) {
                    String spec = rangeHeader.substring("bytes=".length()).trim();
                    int dash = spec.indexOf('-');
                    if (dash != -1) {
                        String sStart = spec.substring(0, dash).trim();
                        String sEnd = spec.substring(dash + 1).trim();
                        if (!sStart.isEmpty()) {
                            try {
                                start = Long.parseLong(sStart);
                            } catch (Exception ignored) {
                            }
                        }
                        if (!sEnd.isEmpty()) {
                            try {
                                end = Long.parseLong(sEnd);
                            } catch (Exception ignored) {
                            }
                        }
                        if (end >= totalLength)
                            end = totalLength - 1;
                        if (start <= end)
                            isRange = true;
                    }
                }

                InputStream is;
                long contentLength;

                if (isRange) {
                    raf = new RandomAccessFile(file, "r");
                    raf.seek(start);
                    contentLength = end - start + 1;
                    FileInputStream fis = new FileInputStream(raf.getFD());
                    is = new BoundedInputStream(fis, contentLength, raf);
                } else {
                    contentLength = totalLength;
                    is = new FileInputStream(file);
                }

                Map<String, String> headers = new HashMap<>();
                headers.put("Accept-Ranges", "bytes");
                headers.put("Access-Control-Allow-Origin", "*");
                headers.put("Content-Type", "audio/mp4");

                if (isRange) {
                    headers.put("Content-Range", "bytes " + start + "-" + end + "/" + totalLength);
                    headers.put("Content-Length", String.valueOf(contentLength));
                    return new WebResourceResponse("audio/mp4", null, 206, "Partial Content", headers, is);
                } else {
                    headers.put("Content-Length", String.valueOf(contentLength));
                    return new WebResourceResponse("audio/mp4", null, 200, "OK", headers, is);
                }
            } catch (Exception e) {
                if (raf != null) {
                    try {
                        raf.close();
                    } catch (Exception ignored) {
                    }
                }
                Log.e(TAG, "Stream error", e);
                return null;
            }
        }

        private static void skipFully(InputStream in, long bytesToSkip) throws IOException {
            long remaining = bytesToSkip;
            byte[] skipBuffer = null;
            while (remaining > 0) {
                long skipped = in.skip(remaining);
                if (skipped <= 0) {
                    if (skipBuffer == null)
                        skipBuffer = new byte[4096];
                    int read = in.read(skipBuffer, 0, (int) Math.min(remaining, skipBuffer.length));
                    if (read == -1)
                        break;
                    remaining -= read;
                } else {
                    remaining -= skipped;
                }
            }
        }

        private WebResourceResponse serveLocalMediaStream(Uri uri, Map<String, String> requestHeaders) {
            AssetFileDescriptor afd = null;
            try {
                afd = getContentResolver().openAssetFileDescriptor(uri, "r");
                if (afd == null)
                    return null;
                long totalLength = afd.getLength();

                String rangeHeader = null;
                if (requestHeaders != null) {
                    for (Map.Entry<String, String> entry : requestHeaders.entrySet()) {
                        if ("range".equalsIgnoreCase(entry.getKey())) {
                            rangeHeader = entry.getValue();
                            break;
                        }
                    }
                }

                long start = 0;
                long end = totalLength > 0 ? (totalLength - 1) : 0;
                boolean isRange = false;

                if (rangeHeader != null && rangeHeader.startsWith("bytes=") && totalLength > 0) {
                    String spec = rangeHeader.substring("bytes=".length()).trim();
                    int dash = spec.indexOf('-');
                    if (dash != -1) {
                        String sStart = spec.substring(0, dash).trim();
                        String sEnd = spec.substring(dash + 1).trim();
                        if (!sStart.isEmpty()) {
                            try {
                                start = Long.parseLong(sStart);
                            } catch (Exception ignored) {
                            }
                        }
                        if (!sEnd.isEmpty()) {
                            try {
                                end = Long.parseLong(sEnd);
                            } catch (Exception ignored) {
                            }
                        }
                        if (end >= totalLength)
                            end = totalLength - 1;
                        if (start <= end)
                            isRange = true;
                    }
                }

                FileInputStream fis = afd.createInputStream();
                if (isRange && start > 0) {
                    skipFully(fis, start);
                }

                long contentLength = isRange ? (end - start + 1) : totalLength;
                InputStream is = new BoundedInputStream(fis, contentLength > 0 ? contentLength : 0, afd);

                Map<String, String> headers = new HashMap<>();
                headers.put("Accept-Ranges", "bytes");
                headers.put("Access-Control-Allow-Origin", "*");
                headers.put("Content-Type", "audio/mpeg");

                if (isRange) {
                    headers.put("Content-Range", "bytes " + start + "-" + end + "/" + totalLength);
                    headers.put("Content-Length", String.valueOf(contentLength));
                    return new WebResourceResponse("audio/mpeg", null, 206, "Partial Content", headers, is);
                } else {
                    if (contentLength > 0)
                        headers.put("Content-Length", String.valueOf(contentLength));
                    return new WebResourceResponse("audio/mpeg", null, 200, "OK", headers, is);
                }
            } catch (Exception e) {
                if (afd != null) {
                    try {
                        afd.close();
                    } catch (Exception ignored) {
                    }
                }
                Log.e(TAG, "Error in serveLocalMediaStream", e);
                return null;
            }
        }

        private WebResourceResponse emptyJsonArrayResponse() {
            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                    new ByteArrayInputStream("[]".getBytes(StandardCharsets.UTF_8)));
        }

        private WebResourceResponse emptyJsonObjectResponse() {
            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers,
                    new ByteArrayInputStream("{}".getBytes(StandardCharsets.UTF_8)));
        }

        private WebResourceResponse getDefaultCoverSvg(String title) {
            String safeTitle = title != null ? title.replaceAll("[^a-zA-Z0-9 ]", "") : "Musiqora";
            String svg = "<svg width=\"300\" height=\"300\" viewBox=\"0 0 300 300\" xmlns=\"http://www.w3.org/2000/svg\">"
                    +
                    "<defs><linearGradient id=\"g\" x1=\"0%\" y1=\"0%\" x2=\"100%\" y2=\"100%\">" +
                    "<stop offset=\"0%\" stop-color=\"#f5d77f\"/><stop offset=\"100%\" stop-color=\"#b8860b\"/>" +
                    "</linearGradient></defs>" +
                    "<rect width=\"300\" height=\"300\" fill=\"#121519\"/>" +
                    "<circle cx=\"150\" cy=\"125\" r=\"55\" fill=\"url(#g)\" opacity=\"0.2\"/>" +
                    "<polygon points=\"138,100 138,150 178,125\" fill=\"url(#g)\"/>" +
                    "<text x=\"150\" y=\"225\" font-family=\"sans-serif\" font-size=\"18\" font-weight=\"bold\" fill=\"#ffffff\" text-anchor=\"middle\">"
                    + safeTitle + "</text>" +
                    "<text x=\"150\" y=\"255\" font-family=\"sans-serif\" font-size=\"11\" font-weight=\"bold\" letter-spacing=\"2\" fill=\"url(#g)\" text-anchor=\"middle\">MUSIQORA</text>"
                    +
                    "</svg>";
            byte[] bytes = svg.getBytes(StandardCharsets.UTF_8);
            Map<String, String> headers = new HashMap<>();
            headers.put("Access-Control-Allow-Origin", "*");
            return new WebResourceResponse("image/svg+xml", "UTF-8", 200, "OK", headers,
                    new ByteArrayInputStream(bytes));
        }
    }

    private static class BoundedInputStream extends InputStream {
        private final InputStream in;
        private final Closeable extraToClose;
        private long remaining;

        public BoundedInputStream(InputStream in, long limit) {
            this(in, limit, null);
        }

        public BoundedInputStream(InputStream in, long limit, Closeable extraToClose) {
            this.in = in;
            this.remaining = limit;
            this.extraToClose = extraToClose;
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0)
                return -1;
            int b = in.read();
            if (b != -1)
                remaining--;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (remaining <= 0)
                return -1;
            long toRead = Math.min(len, remaining);
            int read = in.read(b, off, (int) toRead);
            if (read != -1)
                remaining -= read;
            return read;
        }

        @Override
        public void close() throws IOException {
            try {
                in.close();
            } finally {
                if (extraToClose != null) {
                    try {
                        extraToClose.close();
                    } catch (Exception ignored) {
                    }
                }
            }
        }
    }
}
