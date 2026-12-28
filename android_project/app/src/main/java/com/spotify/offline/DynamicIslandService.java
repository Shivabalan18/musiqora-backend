package com.spotify.offline;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.PorterDuff;
import android.graphics.PorterDuffXfermode;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.drawable.GradientDrawable;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.PowerManager;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

public class DynamicIslandService extends Service {

    private static final String TAG = "DynamicIslandService";
    private static final String CHANNEL_ID = "musiqora_island_channel";

    public static final String ACTION_TOGGLE_PLAY = "com.spotify.offline.ACTION_TOGGLE_PLAY";
    public static final String ACTION_NEXT = "com.spotify.offline.ACTION_NEXT";
    public static final String ACTION_PREV = "com.spotify.offline.ACTION_PREV";
    public static final String ACTION_HIDE = "ACTION_HIDE";
    public static final String ACTION_UPDATE_PROGRESS = "com.spotify.offline.ACTION_UPDATE_PROGRESS";

    private WindowManager windowManager;
    private FrameLayout rootContainer;
    private LinearLayout compactContainer;
    private LinearLayout expandedContainer;
    private ImageView artImageViewCompact;
    private ImageView artImageViewExpanded;
    private SoundwaveView soundwaveView;
    private TextView compactTimerText;
    private TextView expandedTitle;
    private TextView expandedArtist;
    private TextView expandedTimeCurrent;
    private TextView expandedTimeDuration;
    private View expandedProgressBarFill;
    private FrameLayout expandedProgressBarTrack;
    private ImageButton expandedPlayBtn;
    private WindowManager.LayoutParams params;

    private MediaSession mediaSession;
    private boolean isShowing = false;
    private static DynamicIslandService instance;

    public static DynamicIslandService getInstance() {
        return instance;
    }

    private PowerManager.WakeLock serviceWakeLock;
    private WifiManager.WifiLock serviceWifiLock;

    private boolean isExpanded = false;
    private boolean currentPlaying = true;
    private String currentTitle = "Musiqora";
    private String currentArtist = "Studio Lossless";
    private String currentCover = "";
    private volatile String loadedCover = null;
    private Bitmap currentArtBitmap = null;
    private long currentPositionMs = 0;
    private long currentDurationMs = 0;

    private final Handler collapseHandler = new Handler(Looper.getMainLooper());
    private final Runnable autoCollapseRunnable = this::collapseIsland;

    private final Handler progressTickerHandler = new Handler(Looper.getMainLooper());
    private final Runnable progressTickerRunnable = new Runnable() {
        @Override
        public void run() {
            if (currentPlaying && currentDurationMs > 0) {
                currentPositionMs = Math.min(currentPositionMs + 1000, currentDurationMs);
                updateIslandTimerViews();
                updateMediaSessionProgressOnly();
            }
            progressTickerHandler.postDelayed(this, 1000);
        }
    };

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;

        // Initialize Background Playback WakeLock and WifiLock for locked screen
        // endurance
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                serviceWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Musiqora:ServiceWakeLock");
                serviceWakeLock.setReferenceCounted(false);
            }
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                serviceWifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "Musiqora:ServiceWifiLock");
                serviceWifiLock.setReferenceCounted(false);
            }
        } catch (Exception e) {
            Log.w(TAG, "Service WakeLock init failed", e);
        }

        createNotificationChannel();
        initMediaSession();
        progressTickerHandler.postDelayed(progressTickerRunnable, 1000);
        try {
            Notification notification = buildMediaNotification("Playing in Dynamic Island");
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(999, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(999, notification);
            }
        } catch (Exception e) {
            Log.e(TAG, "Error starting foreground notification", e);
        }
    }

    public void updateServiceLocks(boolean playing) {
        try {
            if (playing) {
                if (serviceWakeLock != null && !serviceWakeLock.isHeld())
                    serviceWakeLock.acquire(24 * 60 * 60 * 1000L);
                if (serviceWifiLock != null && !serviceWifiLock.isHeld())
                    serviceWifiLock.acquire();
            } else {
                new Handler(Looper.getMainLooper()).postDelayed(() -> {
                    if (!currentPlaying) {
                        try {
                            if (serviceWakeLock != null && serviceWakeLock.isHeld())
                                serviceWakeLock.release();
                            if (serviceWifiLock != null && serviceWifiLock.isHeld())
                                serviceWifiLock.release();
                        } catch (Exception ignored) {
                        }
                    }
                }, 10000);
            }
        } catch (Exception ignored) {
        }
    }

    public void updateProgressDirect(long posMs, long durMs, boolean playing) {
        currentPositionMs = posMs;
        currentDurationMs = durMs;
        currentPlaying = playing;
        new Handler(Looper.getMainLooper()).post(() -> {
            updateIslandTimerViews();
            updateMediaSessionProgressOnly();
        });
        updateServiceLocks(playing);
    }

    private void initMediaSession() {
        try {
            mediaSession = new MediaSession(this, "MusiqoraDynamicIslandSession");
            mediaSession
                    .setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
            mediaSession.setCallback(new MediaSession.Callback() {
                @Override
                public void onPlay() {
                    handlePlaybackAction("ACTION_PLAY");
                }

                @Override
                public void onPause() {
                    handlePlaybackAction("ACTION_PAUSE");
                }

                @Override
                public void onSkipToNext() {
                    handlePlaybackAction(ACTION_NEXT);
                }

                @Override
                public void onSkipToPrevious() {
                    handlePlaybackAction(ACTION_PREV);
                }

                @Override
                public void onSeekTo(long pos) {
                    MainActivity.sendPlaybackCommand("SEEK:" + (pos / 1000));
                }
            });
            mediaSession.setActive(true);
        } catch (Exception e) {
            Log.e(TAG, "Error initializing MediaSession", e);
        }
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "Dynamic Island & Media Player",
                    NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Musiqora Floating Dynamic Island & Lock Screen Media Player");
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null)
                nm.createNotificationChannel(channel);
        }
    }

    private Notification buildMediaNotification(String text) {
        Intent appIntent = new Intent(this, MainActivity.class);
        appIntent.setFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
        PendingIntent appPi = PendingIntent.getActivity(this, 10, appIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        // Control Pending Intents via BroadcastReceiver to prevent
        // ForegroundServiceStartNotAllowedException on Android 12+
        Intent prevIntent = new Intent(this, MediaNotificationReceiver.class).setAction(ACTION_PREV);
        PendingIntent prevPi = PendingIntent.getBroadcast(this, 11, prevIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent playIntent = new Intent(this, MediaNotificationReceiver.class).setAction(ACTION_TOGGLE_PLAY);
        PendingIntent playPi = PendingIntent.getBroadcast(this, 12, playIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent nextIntent = new Intent(this, MediaNotificationReceiver.class).setAction(ACTION_NEXT);
        PendingIntent nextPi = PendingIntent.getBroadcast(this, 13, nextIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder = new Notification.Builder(this, CHANNEL_ID);
        } else {
            builder = new Notification.Builder(this);
        }

        int playIconRes = currentPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play;

        builder.setContentTitle(currentTitle.isEmpty() ? "Musiqora" : currentTitle)
                .setContentText(currentArtist.isEmpty() ? text : currentArtist)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentIntent(appPi)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOngoing(currentPlaying);

        if (currentArtBitmap != null) {
            builder.setLargeIcon(currentArtBitmap);
        } else {
            Bitmap def = BitmapFactory.decodeResource(getResources(), R.mipmap.ic_launcher);
            if (def != null)
                builder.setLargeIcon(def);
        }

        // Actions: 0 = Prev, 1 = Play/Pause, 2 = Next
        builder.addAction(
                new Notification.Action.Builder(android.R.drawable.ic_media_previous, "Previous", prevPi).build());
        builder.addAction(
                new Notification.Action.Builder(playIconRes, currentPlaying ? "Pause" : "Play", playPi).build());
        builder.addAction(new Notification.Action.Builder(android.R.drawable.ic_media_next, "Next", nextPi).build());

        // Android 13+ MediaStyle
        Notification.MediaStyle mediaStyle = new Notification.MediaStyle();
        mediaStyle.setShowActionsInCompactView(0, 1, 2);
        if (mediaSession != null) {
            mediaStyle.setMediaSession(mediaSession.getSessionToken());
        }
        builder.setStyle(mediaStyle);

        return builder.build();
    }

    private static String formatTimeMs(long ms) {
        if (ms < 0)
            ms = 0;
        long totalSec = ms / 1000;
        long m = totalSec / 60;
        long s = totalSec % 60;
        return String.format(java.util.Locale.US, "%d:%02d", m, s);
    }

    private void updateMediaSessionProgressOnly() {
        if (mediaSession == null)
            return;
        try {
            long pos = currentPositionMs > 0 ? currentPositionMs : 0;
            PlaybackState.Builder stateBuilder = new PlaybackState.Builder()
                    .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE |
                            PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SKIP_TO_PREVIOUS |
                            PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_SEEK_TO)
                    .setState(
                            currentPlaying ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                            pos,
                            currentPlaying ? 1.0f : 0.0f,
                            SystemClock.elapsedRealtime());
            mediaSession.setPlaybackState(stateBuilder.build());
        } catch (Exception ignored) {
        }
    }

    private void updateMediaSessionState() {
        if (mediaSession == null)
            return;
        try {
            long pos = currentPositionMs > 0 ? currentPositionMs : 0;
            PlaybackState.Builder stateBuilder = new PlaybackState.Builder()
                    .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE |
                            PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SKIP_TO_PREVIOUS |
                            PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_SEEK_TO)
                    .setState(
                            currentPlaying ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                            pos,
                            currentPlaying ? 1.0f : 0.0f,
                            SystemClock.elapsedRealtime());
            mediaSession.setPlaybackState(stateBuilder.build());

            MediaMetadata.Builder metaBuilder = new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, currentTitle)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, currentArtist)
                    .putString(MediaMetadata.METADATA_KEY_ALBUM, "Musiqora");

            if (currentDurationMs > 0) {
                metaBuilder.putLong(MediaMetadata.METADATA_KEY_DURATION, currentDurationMs);
            }

            if (currentArtBitmap != null) {
                metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, currentArtBitmap);
                metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_ART, currentArtBitmap);
            }
            mediaSession.setMetadata(metaBuilder.build());
        } catch (Exception e) {
            Log.e(TAG, "Error updating MediaSession state", e);
        }
    }

    private void updateIslandTimerViews() {
        String curStr = formatTimeMs(currentPositionMs);
        String durStr = formatTimeMs(currentDurationMs);

        if (compactTimerText != null) {
            compactTimerText.setText(curStr);
        }
        if (expandedTimeCurrent != null) {
            expandedTimeCurrent.setText(curStr);
        }
        if (expandedTimeDuration != null) {
            expandedTimeDuration.setText(durStr);
        }
        if (expandedProgressBarFill != null && expandedProgressBarTrack != null && currentDurationMs > 0) {
            float pct = Math.min(1.0f, Math.max(0.0f, (float) currentPositionMs / currentDurationMs));
            int trackWidth = expandedProgressBarTrack.getWidth();
            if (trackWidth > 0) {
                FrameLayout.LayoutParams fillParams = (FrameLayout.LayoutParams) expandedProgressBarFill
                        .getLayoutParams();
                fillParams.width = (int) (trackWidth * pct);
                expandedProgressBarFill.setLayoutParams(fillParams);
            }
        }
    }

    public void handlePlaybackAction(String action) {
        if (ACTION_TOGGLE_PLAY.equals(action)) {
            currentPlaying = !currentPlaying;
            if (expandedPlayBtn != null) {
                expandedPlayBtn.setImageResource(
                        currentPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play);
            }
            if (soundwaveView != null)
                soundwaveView.setPlaying(currentPlaying);
            MainActivity.sendPlaybackCommand("TOGGLE_PLAY");
            vibrateDevice(20);
            updateMediaSessionState();
            updateServiceLocks(currentPlaying);
            updateNotification();
        } else if ("ACTION_PAUSE".equals(action)) {
            currentPlaying = false;
            if (expandedPlayBtn != null) {
                expandedPlayBtn.setImageResource(android.R.drawable.ic_media_play);
            }
            if (soundwaveView != null)
                soundwaveView.setPlaying(false);
            MainActivity.sendPlaybackCommand("PAUSE");
            vibrateDevice(20);
            updateMediaSessionState();
            updateServiceLocks(false);
            updateNotification();
        } else if ("ACTION_PLAY".equals(action)) {
            currentPlaying = true;
            if (expandedPlayBtn != null) {
                expandedPlayBtn.setImageResource(android.R.drawable.ic_media_pause);
            }
            if (soundwaveView != null)
                soundwaveView.setPlaying(true);
            MainActivity.sendPlaybackCommand("PLAY");
            vibrateDevice(20);
            updateMediaSessionState();
            updateServiceLocks(true);
            updateNotification();
        } else if (ACTION_NEXT.equals(action)) {
            MainActivity.sendPlaybackCommand("NEXT");
            vibrateDevice(25);
        } else if (ACTION_PREV.equals(action)) {
            MainActivity.sendPlaybackCommand("PREV");
            vibrateDevice(25);
        }
    }

    private void updateNotification() {
        try {
            Notification notification = buildMediaNotification("Playing in Dynamic Island");
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null)
                nm.notify(999, notification);
        } catch (Exception e) {
            Log.w(TAG, "Failed to update notification", e);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null)
            return START_NOT_STICKY;

        String action = intent.getAction();
        if (ACTION_UPDATE_PROGRESS.equals(action)) {
            currentPositionMs = intent.getLongExtra("POSITION_MS", currentPositionMs);
            currentDurationMs = intent.getLongExtra("DURATION_MS", currentDurationMs);
            currentPlaying = intent.getBooleanExtra("IS_PLAYING", currentPlaying);
            updateIslandTimerViews();
            updateMediaSessionProgressOnly();
            return START_STICKY;
        }

        if (ACTION_HIDE.equals(action)) {
            removeIslandView();
            if (currentTitle != null && !currentTitle.isEmpty()) {
                updateMediaSessionState();
                return START_STICKY;
            }
            if (!currentPlaying) {
                stopSelf();
                return START_NOT_STICKY;
            }
            return START_STICKY;
        }

        if (ACTION_TOGGLE_PLAY.equals(action) || "ACTION_PAUSE".equals(action) ||
                "ACTION_PLAY".equals(action) || ACTION_NEXT.equals(action) || ACTION_PREV.equals(action)) {
            handlePlaybackAction(action);
            return START_STICKY;
        }

        currentPlaying = intent.getBooleanExtra("IS_PLAYING", currentPlaying);
        currentPositionMs = intent.getLongExtra("POSITION_MS", currentPositionMs);
        currentDurationMs = intent.getLongExtra("DURATION_MS", currentDurationMs);
        String t = intent.getStringExtra("TITLE");
        if (t != null && !t.isEmpty())
            currentTitle = t;
        String a = intent.getStringExtra("ARTIST");
        if (a != null)
            currentArtist = a;
        String c = intent.getStringExtra("COVER_URL");
        if (c != null)
            currentCover = c;

        updateIslandTimerViews();
        showIslandView();
        // The notification and lock screen need the cover even without the floating island
        loadArtImage(currentCover);
        updateMediaSessionState();
        Notification notification = buildMediaNotification("Playing in Dynamic Island");
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null)
            nm.notify(999, notification);

        updateServiceLocks(currentPlaying);
        return START_STICKY;
    }

    private void showIslandView() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this)) {
            Log.w(TAG, "Cannot draw overlays: permission not granted");
            return;
        }

        if (windowManager == null) {
            windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        }

        if (rootContainer == null) {
            createIslandViews();
            loadedCover = null; // the new views have no cover yet
        }

        // Update Text
        if (expandedTitle != null)
            expandedTitle.setText(currentTitle);
        if (expandedArtist != null)
            expandedArtist.setText(currentArtist);
        if (expandedPlayBtn != null) {
            expandedPlayBtn.setImageResource(
                    currentPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play);
        }

        // Update Soundwave
        if (soundwaveView != null) {
            soundwaveView.setPlaying(currentPlaying);
        }

        if (!isShowing && rootContainer != null && windowManager != null) {
            try {
                windowManager.addView(rootContainer, params);
                isShowing = true;
            } catch (Exception e) {
                Log.e(TAG, "Failed to add island view", e);
            }
        }
    }

    private void createIslandViews() {
        float density = getResources().getDisplayMetrics().density;

        rootContainer = new FrameLayout(this);

        // ================= 1. COMPACT ISLAND CAPSULE =================
        compactContainer = new LinearLayout(this);
        compactContainer.setOrientation(LinearLayout.HORIZONTAL);
        compactContainer.setGravity(Gravity.CENTER_VERTICAL);
        int padL = (int) (4 * density);
        int padV = (int) (3 * density);
        int padR = (int) (8 * density);
        compactContainer.setPadding(padL, padV, padR, padV);

        GradientDrawable compactBg = new GradientDrawable();
        compactBg.setColor(0xFF000000);
        compactBg.setCornerRadius(9999f);
        compactContainer.setBackground(compactBg);

        artImageViewCompact = new ImageView(this);
        int artSize = (int) (22 * density);
        LinearLayout.LayoutParams artParams = new LinearLayout.LayoutParams(artSize, artSize);
        artImageViewCompact.setLayoutParams(artParams);
        artImageViewCompact.setScaleType(ImageView.ScaleType.CENTER_CROP);
        artImageViewCompact.setImageResource(R.mipmap.ic_launcher);
        compactContainer.addView(artImageViewCompact);

        compactTimerText = new TextView(this);
        compactTimerText.setText(formatTimeMs(currentPositionMs));
        compactTimerText.setTextColor(Color.parseColor("#00FFA3"));
        compactTimerText.setTextSize(10.5f);
        compactTimerText.setTypeface(null, android.graphics.Typeface.BOLD);
        compactTimerText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams timerParams = new LinearLayout.LayoutParams(
                (int) (48 * density),
                LinearLayout.LayoutParams.WRAP_CONTENT);
        timerParams.setMargins((int) (4 * density), 0, (int) (4 * density), 0);
        compactTimerText.setLayoutParams(timerParams);
        compactContainer.addView(compactTimerText);

        soundwaveView = new SoundwaveView(this);
        int waveWidth = (int) (20 * density);
        int waveHeight = (int) (14 * density);
        LinearLayout.LayoutParams waveParams = new LinearLayout.LayoutParams(waveWidth, waveHeight);
        soundwaveView.setLayoutParams(waveParams);
        soundwaveView.setClickable(true);
        soundwaveView.setFocusable(false);
        soundwaveView.setOnClickListener(v -> {
            vibrateDevice(20);
            currentPlaying = !currentPlaying;
            if (soundwaveView != null)
                soundwaveView.setPlaying(currentPlaying);
            if (expandedPlayBtn != null) {
                expandedPlayBtn.setImageResource(
                        currentPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play);
            }
            MainActivity.sendPlaybackCommand("TOGGLE_PLAY");
            updateMediaSessionState();
        });
        compactContainer.addView(soundwaveView);

        // Tapping compact capsule expands it; Long-press brings MainActivity to front
        compactContainer.setClickable(true);
        compactContainer.setFocusable(false);
        compactContainer.setOnClickListener(v -> {
            vibrateDevice(15);
            expandIsland();
        });
        compactContainer.setOnLongClickListener(v -> {
            vibrateDevice(30);
            openMainActivity();
            return true;
        });

        rootContainer.addView(compactContainer);

        // ================= 2. EXPANDED FLOATING ISLAND OVERLAY =================
        expandedContainer = new LinearLayout(this);
        expandedContainer.setOrientation(LinearLayout.VERTICAL);
        expandedContainer.setGravity(Gravity.CENTER_HORIZONTAL);
        int expPad = (int) (10 * density);
        expandedContainer.setPadding(expPad, expPad, expPad, (int) (8 * density));
        expandedContainer.setVisibility(View.GONE);

        GradientDrawable expBg = new GradientDrawable();
        expBg.setColor(0xF005070C);
        expBg.setCornerRadius(26 * density);
        expBg.setStroke((int) (1 * density), 0x33FFFFFF);
        expandedContainer.setBackground(expBg);

        // Top Row: Artwork + Track Info + Actions
        LinearLayout topRow = new LinearLayout(this);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        topRow.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));

        // Expanded Art (38dp x 38dp)
        artImageViewExpanded = new ImageView(this);
        int expArtSize = (int) (38 * density);
        LinearLayout.LayoutParams expArtParams = new LinearLayout.LayoutParams(expArtSize, expArtSize);
        artImageViewExpanded.setLayoutParams(expArtParams);
        artImageViewExpanded.setScaleType(ImageView.ScaleType.CENTER_CROP);
        artImageViewExpanded.setImageResource(R.mipmap.ic_launcher);
        artImageViewExpanded.setOnClickListener(v -> openMainActivity());
        topRow.addView(artImageViewExpanded);

        // Track Info Middle Column (Weight 1)
        LinearLayout infoLayout = new LinearLayout(this);
        infoLayout.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams infoParams = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT,
                1.0f);
        infoParams.setMargins((int) (8 * density), 0, (int) (6 * density), 0);
        infoLayout.setLayoutParams(infoParams);
        infoLayout.setOnClickListener(v -> openMainActivity());

        expandedTitle = new TextView(this);
        expandedTitle.setText(currentTitle);
        expandedTitle.setTextColor(Color.WHITE);
        expandedTitle.setTextSize(13f);
        expandedTitle.setTypeface(null, android.graphics.Typeface.BOLD);
        expandedTitle.setSingleLine(true);
        expandedTitle.setEllipsize(TextUtils.TruncateAt.MARQUEE);
        expandedTitle.setSelected(true);
        infoLayout.addView(expandedTitle);

        expandedArtist = new TextView(this);
        expandedArtist.setText(currentArtist);
        expandedArtist.setTextColor(Color.parseColor("#B3B3B3"));
        expandedArtist.setTextSize(11f);
        expandedArtist.setSingleLine(true);
        expandedArtist.setEllipsize(TextUtils.TruncateAt.END);
        expandedArtist.setPadding(0, (int) (2 * density), 0, 0);
        infoLayout.addView(expandedArtist);

        topRow.addView(infoLayout);

        // Expanded Action Buttons (Prev, Play/Pause, Next, Collapse)
        LinearLayout actionsLayout = new LinearLayout(this);
        actionsLayout.setOrientation(LinearLayout.HORIZONTAL);
        actionsLayout.setGravity(Gravity.CENTER_VERTICAL);

        // Previous Button
        ImageButton btnPrev = new ImageButton(this);
        int btnSize = (int) (30 * density);
        LinearLayout.LayoutParams btnParams = new LinearLayout.LayoutParams(btnSize, btnSize);
        btnPrev.setLayoutParams(btnParams);
        btnPrev.setBackgroundResource(android.R.color.transparent);
        btnPrev.setImageResource(android.R.drawable.ic_media_previous);
        btnPrev.setColorFilter(Color.WHITE);
        btnPrev.setOnClickListener(v -> {
            vibrateDevice(20);
            MainActivity.sendPlaybackCommand("PREV");
            resetAutoCollapseTimer();
        });
        actionsLayout.addView(btnPrev);

        // Play / Pause Button (Circular Gold #FF003F)
        expandedPlayBtn = new ImageButton(this);
        int playSize = (int) (34 * density);
        LinearLayout.LayoutParams playParams = new LinearLayout.LayoutParams(playSize, playSize);
        playParams.setMargins((int) (3 * density), 0, (int) (3 * density), 0);
        expandedPlayBtn.setLayoutParams(playParams);
        GradientDrawable playBg = new GradientDrawable();
        playBg.setShape(GradientDrawable.OVAL);
        playBg.setColor(Color.parseColor("#00D2FF"));
        expandedPlayBtn.setBackground(playBg);
        expandedPlayBtn.setImageResource(
                currentPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play);
        expandedPlayBtn.setColorFilter(Color.BLACK);
        expandedPlayBtn.setOnClickListener(v -> {
            vibrateDevice(25);
            currentPlaying = !currentPlaying;
            expandedPlayBtn.setImageResource(
                    currentPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play);
            if (soundwaveView != null)
                soundwaveView.setPlaying(currentPlaying);
            MainActivity.sendPlaybackCommand("TOGGLE_PLAY");
            updateMediaSessionState();
            resetAutoCollapseTimer();
        });
        actionsLayout.addView(expandedPlayBtn);

        // Next Button
        ImageButton btnNext = new ImageButton(this);
        btnNext.setLayoutParams(btnParams);
        btnNext.setBackgroundResource(android.R.color.transparent);
        btnNext.setImageResource(android.R.drawable.ic_media_next);
        btnNext.setColorFilter(Color.WHITE);
        btnNext.setOnClickListener(v -> {
            vibrateDevice(20);
            MainActivity.sendPlaybackCommand("NEXT");
            resetAutoCollapseTimer();
        });
        actionsLayout.addView(btnNext);

        // Collapse Button (Chevron down)
        ImageButton btnCollapse = new ImageButton(this);
        int colSize = (int) (24 * density);
        LinearLayout.LayoutParams colParams = new LinearLayout.LayoutParams(colSize, colSize);
        colParams.setMargins((int) (4 * density), 0, 0, 0);
        btnCollapse.setLayoutParams(colParams);
        btnCollapse.setBackgroundResource(android.R.color.transparent);
        btnCollapse.setImageResource(android.R.drawable.arrow_down_float);
        btnCollapse.setColorFilter(Color.parseColor("#80FFFFFF"));
        btnCollapse.setOnClickListener(v -> {
            vibrateDevice(15);
            collapseIsland();
        });
        actionsLayout.addView(btnCollapse);

        topRow.addView(actionsLayout);
        expandedContainer.addView(topRow);

        // Bottom Progress Bar & Timestamps Row
        LinearLayout progressSection = new LinearLayout(this);
        progressSection.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams progParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        progParams.setMargins(0, (int) (6 * density), 0, 0);
        progressSection.setLayoutParams(progParams);

        // Progress Bar Track (Clickable to Seek)
        expandedProgressBarTrack = new FrameLayout(this);
        int trackH = (int) (4 * density);
        LinearLayout.LayoutParams trackParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                trackH);
        expandedProgressBarTrack.setLayoutParams(trackParams);
        GradientDrawable trackBg = new GradientDrawable();
        trackBg.setColor(0x33FFFFFF);
        trackBg.setCornerRadius(2 * density);
        expandedProgressBarTrack.setBackground(trackBg);

        expandedProgressBarFill = new View(this);
        FrameLayout.LayoutParams fillParams = new FrameLayout.LayoutParams(0, trackH);
        expandedProgressBarFill.setLayoutParams(fillParams);
        GradientDrawable fillBg = new GradientDrawable();
        fillBg.setColor(Color.parseColor("#00FFA3"));
        fillBg.setCornerRadius(2 * density);
        expandedProgressBarFill.setBackground(fillBg);
        expandedProgressBarTrack.addView(expandedProgressBarFill);

        expandedProgressBarTrack.setOnTouchListener((v, event) -> {
            if (event.getAction() == android.view.MotionEvent.ACTION_DOWN ||
                    event.getAction() == android.view.MotionEvent.ACTION_UP) {
                float touchX = event.getX();
                float width = v.getWidth();
                if (width > 0 && currentDurationMs > 0) {
                    float ratio = Math.max(0.0f, Math.min(1.0f, touchX / width));
                    long targetMs = (long) (ratio * currentDurationMs);
                    currentPositionMs = targetMs;
                    updateIslandTimerViews();
                    MainActivity.sendPlaybackCommand("SEEK:" + (targetMs / 1000));
                    resetAutoCollapseTimer();
                    return true;
                }
            }
            return false;
        });

        progressSection.addView(expandedProgressBarTrack);

        // Timestamps (Current Time on Left, Duration on Right)
        LinearLayout timeRow = new LinearLayout(this);
        timeRow.setOrientation(LinearLayout.HORIZONTAL);
        timeRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams timeRowParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        timeRowParams.setMargins(0, (int) (3 * density), 0, 0);
        timeRow.setLayoutParams(timeRowParams);

        expandedTimeCurrent = new TextView(this);
        expandedTimeCurrent.setText(formatTimeMs(currentPositionMs));
        expandedTimeCurrent.setTextColor(Color.parseColor("#00D2FF"));
        expandedTimeCurrent.setTextSize(9.5f);
        expandedTimeCurrent.setTypeface(null, android.graphics.Typeface.BOLD);
        timeRow.addView(expandedTimeCurrent);

        View timeSpacer = new View(this);
        LinearLayout.LayoutParams timeSpacerParams = new LinearLayout.LayoutParams(0, 1, 1.0f);
        timeSpacer.setLayoutParams(timeSpacerParams);
        timeRow.addView(timeSpacer);

        expandedTimeDuration = new TextView(this);
        expandedTimeDuration.setText(formatTimeMs(currentDurationMs));
        expandedTimeDuration.setTextColor(Color.parseColor("#888888"));
        expandedTimeDuration.setTextSize(9.5f);
        timeRow.addView(expandedTimeDuration);

        progressSection.addView(timeRow);
        expandedContainer.addView(progressSection);

        rootContainer.addView(expandedContainer);

        // Window Layout Params
        int layoutType = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;

        params = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                layoutType,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE |
                        WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN |
                        WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT);

        params.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;

        int statusBarHeight = (int) (28 * density);
        int resId = getResources().getIdentifier("status_bar_height", "dimen", "android");
        if (resId > 0) {
            statusBarHeight = getResources().getDimensionPixelSize(resId);
        }
        int pillHeight = (int) (28 * density);
        int topMargin = Math.max((int) (4 * density), (statusBarHeight - pillHeight) / 2);
        params.y = topMargin;
        params.x = 0;
    }

    private void expandIsland() {
        if (isExpanded)
            return;
        isExpanded = true;
        float density = getResources().getDisplayMetrics().density;

        compactContainer.setVisibility(View.GONE);
        expandedContainer.setVisibility(View.VISIBLE);

        params.width = (int) (326 * density);
        params.height = (int) (94 * density);
        params.y = (int) (6 * density);

        if (windowManager != null && rootContainer != null && isShowing) {
            try {
                windowManager.updateViewLayout(rootContainer, params);
            } catch (Exception e) {
                Log.e(TAG, "Error expanding island", e);
            }
        }
        resetAutoCollapseTimer();
    }

    private void collapseIsland() {
        if (!isExpanded)
            return;
        isExpanded = false;
        collapseHandler.removeCallbacks(autoCollapseRunnable);
        float density = getResources().getDisplayMetrics().density;

        expandedContainer.setVisibility(View.GONE);
        compactContainer.setVisibility(View.VISIBLE);

        params.width = WindowManager.LayoutParams.WRAP_CONTENT;
        params.height = WindowManager.LayoutParams.WRAP_CONTENT;

        int statusBarHeight = (int) (28 * density);
        int resId = getResources().getIdentifier("status_bar_height", "dimen", "android");
        if (resId > 0)
            statusBarHeight = getResources().getDimensionPixelSize(resId);
        int pillHeight = (int) (28 * density);
        params.y = Math.max((int) (4 * density), (statusBarHeight - pillHeight) / 2);

        if (windowManager != null && rootContainer != null && isShowing) {
            try {
                windowManager.updateViewLayout(rootContainer, params);
            } catch (Exception e) {
                Log.e(TAG, "Error collapsing island", e);
            }
        }
    }

    private void resetAutoCollapseTimer() {
        collapseHandler.removeCallbacks(autoCollapseRunnable);
        collapseHandler.postDelayed(autoCollapseRunnable, 6000);
    }

    private void openMainActivity() {
        collapseIsland();
        Intent appIntent = new Intent(this, MainActivity.class);
        appIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
        startActivity(appIntent);
    }

    private void vibrateDevice(int ms) {
        try {
            Vibrator v = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            if (v != null && v.hasVibrator()) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    v.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE));
                } else {
                    v.vibrate(ms);
                }
            }
        } catch (Exception ignored) {
        }
    }

    private void loadArtImage(String urlStr) {
        if (urlStr != null && urlStr.equals(loadedCover))
            return; // already loading or shown
        loadedCover = urlStr;
        if (urlStr == null || urlStr.isEmpty() || !urlStr.startsWith("http")) {
            Bitmap def = BitmapFactory.decodeResource(getResources(), R.mipmap.ic_launcher);
            if (def != null) {
                currentArtBitmap = def;
                Bitmap rComp = getRoundedCornerBitmap(def, 128, 24);
                Bitmap rExp = getRoundedCornerBitmap(def, 256, 32);
                if (artImageViewCompact != null)
                    artImageViewCompact.setImageBitmap(rComp);
                if (artImageViewExpanded != null)
                    artImageViewExpanded.setImageBitmap(rExp);
            }
            return;
        }

        new Thread(() -> {
            try {
                URL url = new URL(urlStr);
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(4000);
                conn.setReadTimeout(4000);
                InputStream is = conn.getInputStream();
                Bitmap raw = BitmapFactory.decodeStream(is);
                if (!urlStr.equals(loadedCover))
                    return; // the song changed while its cover was loading
                if (raw != null) {
                    currentArtBitmap = scaleBitmapMax(raw, 512);
                    Bitmap rComp = getRoundedCornerBitmap(raw, 128, 24);
                    Bitmap rExp = getRoundedCornerBitmap(raw, 256, 32);
                    if (raw != currentArtBitmap && !raw.isRecycled()) {
                        raw.recycle();
                    }
                    new Handler(Looper.getMainLooper()).post(() -> {
                        if (artImageViewCompact != null)
                            artImageViewCompact.setImageBitmap(rComp);
                        if (artImageViewExpanded != null)
                            artImageViewExpanded.setImageBitmap(rExp);
                    });
                    updateMediaSessionState();
                    updateNotification();
                }
            } catch (Exception ignored) {
                if (!urlStr.equals(loadedCover))
                    return;
                loadedCover = null; // try again next time
                Bitmap def = BitmapFactory.decodeResource(getResources(), R.mipmap.ic_launcher);
                if (def != null) {
                    currentArtBitmap = def;
                    Bitmap rComp = getRoundedCornerBitmap(def, 128, 24);
                    Bitmap rExp = getRoundedCornerBitmap(def, 256, 32);
                    new Handler(Looper.getMainLooper()).post(() -> {
                        if (artImageViewCompact != null)
                            artImageViewCompact.setImageBitmap(rComp);
                        if (artImageViewExpanded != null)
                            artImageViewExpanded.setImageBitmap(rExp);
                    });
                }
            }
        }).start();
    }

    private static Bitmap scaleBitmapMax(Bitmap bm, int maxDim) {
        if (bm == null)
            return null;
        int w = bm.getWidth();
        int h = bm.getHeight();
        if (w <= maxDim && h <= maxDim)
            return bm;
        float ratio = Math.min((float) maxDim / w, (float) maxDim / h);
        int targetW = Math.max(1, Math.round(w * ratio));
        int targetH = Math.max(1, Math.round(h * ratio));
        return Bitmap.createScaledBitmap(bm, targetW, targetH, true);
    }

    private Bitmap getRoundedCornerBitmap(Bitmap bitmap, int targetSize, float cornerRadius) {
        if (bitmap == null)
            return null;
        int w = bitmap.getWidth();
        int h = bitmap.getHeight();
        int size = Math.min(w, h);
        if (size <= 0)
            return bitmap;

        Bitmap output = Bitmap.createBitmap(targetSize, targetSize, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(output);
        final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setFilterBitmap(true);
        final Rect rect = new Rect((w - size) / 2, (h - size) / 2, (w + size) / 2, (h + size) / 2);
        final Rect dst = new Rect(0, 0, targetSize, targetSize);
        final RectF rectF = new RectF(dst);
        canvas.drawRoundRect(rectF, cornerRadius, cornerRadius, paint);
        paint.setXfermode(new PorterDuffXfermode(PorterDuff.Mode.SRC_IN));
        canvas.drawBitmap(bitmap, rect, dst, paint);
        return output;
    }

    private void removeIslandView() {
        collapseHandler.removeCallbacks(autoCollapseRunnable);
        if (isShowing && rootContainer != null && windowManager != null) {
            try {
                windowManager.removeView(rootContainer);
            } catch (Exception e) {
                Log.e(TAG, "Error removing island view", e);
            }
            isShowing = false;
        }
    }

    /** The app was swiped away: the player went with it, so its notification must not stay behind. */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopForeground(true);
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        if (instance == this)
            instance = null;
        try {
            if (serviceWakeLock != null && serviceWakeLock.isHeld())
                serviceWakeLock.release();
            if (serviceWifiLock != null && serviceWifiLock.isHeld())
                serviceWifiLock.release();
        } catch (Exception ignored) {
        }
        progressTickerHandler.removeCallbacks(progressTickerRunnable);
        collapseHandler.removeCallbacks(autoCollapseRunnable);
        removeIslandView();
        if (mediaSession != null) {
            mediaSession.setActive(false);
            mediaSession.release();
            mediaSession = null;
        }
        super.onDestroy();
    }
}
