package com.spotify.offline;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.PorterDuff;
import android.graphics.PorterDuffXfermode;
import android.graphics.Rect;
import android.graphics.RectF;
import android.widget.RemoteViews;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

public class MusiqoraAppWidgetProvider extends AppWidgetProvider {

    public static final String ACTION_WIDGET_PLAY_PAUSE = "com.spotify.offline.WIDGET_PLAY_PAUSE";
    public static final String ACTION_WIDGET_NEXT = "com.spotify.offline.WIDGET_NEXT";
    public static final String ACTION_WIDGET_PREV = "com.spotify.offline.WIDGET_PREV";

    private static final String PREF_NAME = "musiqora_widget_pref";
    private static final String KEY_TITLE = "widget_title";
    private static final String KEY_ARTIST = "widget_artist";
    private static final String KEY_COVER = "widget_cover";
    private static final String KEY_PLAYING = "widget_playing";

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        for (int appWidgetId : appWidgetIds) {
            updateAppWidget(context, appWidgetManager, appWidgetId);
        }
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        String action = intent.getAction();
        if (action == null) return;

        switch (action) {
            case ACTION_WIDGET_PLAY_PAUSE:
                MainActivity.sendPlaybackCommand("TOGGLE_PLAY");
                break;
            case ACTION_WIDGET_NEXT:
                MainActivity.sendPlaybackCommand("NEXT");
                break;
            case ACTION_WIDGET_PREV:
                MainActivity.sendPlaybackCommand("PREV");
                break;
        }
    }

    public static void updateAllWidgets(Context context, String title, String artist, String coverUrl, boolean isPlaying) {
        SharedPreferences sp = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE);
        sp.edit()
                .putString(KEY_TITLE, title != null ? title : "Musiqora")
                .putString(KEY_ARTIST, artist != null ? artist : "Lossless Sound")
                .putString(KEY_COVER, coverUrl != null ? coverUrl : "")
                .putBoolean(KEY_PLAYING, isPlaying)
                .apply();

        AppWidgetManager appWidgetManager = AppWidgetManager.getInstance(context);
        ComponentName thisWidget = new ComponentName(context, MusiqoraAppWidgetProvider.class);
        int[] appWidgetIds = appWidgetManager.getAppWidgetIds(thisWidget);
        if (appWidgetIds == null || appWidgetIds.length == 0) return;

        for (int id : appWidgetIds) {
            updateAppWidgetBase(context, appWidgetManager, id, title, artist, isPlaying);
        }

        // Single background worker to fetch and safely downsample artwork for all widget instances
        if (coverUrl != null && !coverUrl.isEmpty() && coverUrl.startsWith("http")) {
            new Thread(() -> {
                HttpURLConnection conn = null;
                try {
                    URL url = new URL(coverUrl);
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setConnectTimeout(4000);
                    conn.setReadTimeout(4000);
                    try (InputStream is = conn.getInputStream()) {
                        Bitmap raw = BitmapFactory.decodeStream(is);
                        if (raw != null) {
                            Bitmap rounded = getRoundedCornerBitmap(raw, 256, 28);
                            if (raw != rounded && !raw.isRecycled()) {
                                raw.recycle();
                            }
                            if (rounded != null) {
                                for (int id : appWidgetIds) {
                                    RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_musiqora);
                                    views.setImageViewBitmap(R.id.widget_art, rounded);
                                    appWidgetManager.partiallyUpdateAppWidget(id, views);
                                }
                            }
                        }
                    }
                } catch (Exception ignored) {
                } finally {
                    if (conn != null) {
                        try { conn.disconnect(); } catch (Exception ignored) {}
                    }
                }
            }).start();
        } else {
            for (int id : appWidgetIds) {
                RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_musiqora);
                views.setImageViewResource(R.id.widget_art, R.mipmap.ic_launcher);
                appWidgetManager.partiallyUpdateAppWidget(id, views);
            }
        }
    }

    private static void updateAppWidgetBase(Context context, AppWidgetManager appWidgetManager, int appWidgetId, String title, String artist, boolean isPlaying) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_musiqora);
        views.setTextViewText(R.id.widget_title, title != null ? title : "Musiqora");
        views.setTextViewText(R.id.widget_artist, artist != null ? artist : "Studio Sound • 320 kbps");

        int playIcon = isPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play;
        views.setImageViewResource(R.id.widget_btn_play_pause, playIcon);

        // Intent to launch MainActivity on tapping widget body
        Intent appIntent = new Intent(context, MainActivity.class);
        appIntent.setFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
        PendingIntent appPi = PendingIntent.getActivity(context, 100, appIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        views.setOnClickPendingIntent(R.id.widget_root, appPi);

        // Control PendingIntents
        Intent playIntent = new Intent(context, MusiqoraAppWidgetProvider.class).setAction(ACTION_WIDGET_PLAY_PAUSE);
        PendingIntent playPi = PendingIntent.getBroadcast(context, 101, playIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        views.setOnClickPendingIntent(R.id.widget_btn_play_pause, playPi);

        Intent nextIntent = new Intent(context, MusiqoraAppWidgetProvider.class).setAction(ACTION_WIDGET_NEXT);
        PendingIntent nextPi = PendingIntent.getBroadcast(context, 102, nextIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        views.setOnClickPendingIntent(R.id.widget_btn_next, nextPi);

        Intent prevIntent = new Intent(context, MusiqoraAppWidgetProvider.class).setAction(ACTION_WIDGET_PREV);
        PendingIntent prevPi = PendingIntent.getBroadcast(context, 103, prevIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        views.setOnClickPendingIntent(R.id.widget_btn_prev, prevPi);

        appWidgetManager.updateAppWidget(appWidgetId, views);
    }

    private static void updateAppWidget(Context context, AppWidgetManager appWidgetManager, int appWidgetId) {
        SharedPreferences sp = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE);
        String title = sp.getString(KEY_TITLE, "Musiqora");
        String artist = sp.getString(KEY_ARTIST, "Studio Sound • 320 kbps");
        String coverUrl = sp.getString(KEY_COVER, "");
        boolean isPlaying = sp.getBoolean(KEY_PLAYING, false);

        updateAppWidgetBase(context, appWidgetManager, appWidgetId, title, artist, isPlaying);

        // Async load cover artwork safely scaled to 256x256 to avoid TransactionTooLargeException
        if (coverUrl != null && !coverUrl.isEmpty() && coverUrl.startsWith("http")) {
            new Thread(() -> {
                HttpURLConnection conn = null;
                try {
                    URL url = new URL(coverUrl);
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setConnectTimeout(4000);
                    conn.setReadTimeout(4000);
                    try (InputStream is = conn.getInputStream()) {
                        Bitmap raw = BitmapFactory.decodeStream(is);
                        if (raw != null) {
                            Bitmap rounded = getRoundedCornerBitmap(raw, 256, 28);
                            if (raw != rounded && !raw.isRecycled()) {
                                raw.recycle();
                            }
                            if (rounded != null) {
                                RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_musiqora);
                                views.setImageViewBitmap(R.id.widget_art, rounded);
                                appWidgetManager.partiallyUpdateAppWidget(appWidgetId, views);
                            }
                        }
                    }
                } catch (Exception ignored) {
                } finally {
                    if (conn != null) {
                        try { conn.disconnect(); } catch (Exception ignored) {}
                    }
                }
            }).start();
        } else {
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_musiqora);
            views.setImageViewResource(R.id.widget_art, R.mipmap.ic_launcher);
            appWidgetManager.partiallyUpdateAppWidget(appWidgetId, views);
        }
    }

    private static Bitmap getRoundedCornerBitmap(Bitmap bitmap, int targetSize, float cornerRadius) {
        if (bitmap == null) return null;
        int w = bitmap.getWidth();
        int h = bitmap.getHeight();
        int size = Math.min(w, h);
        if (size <= 0) return bitmap;

        Bitmap output = Bitmap.createBitmap(targetSize, targetSize, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(output);

        Paint paint = new Paint();
        paint.setAntiAlias(true);
        paint.setFilterBitmap(true);

        Rect src = new Rect((w - size) / 2, (h - size) / 2, (w + size) / 2, (h + size) / 2);
        Rect dst = new Rect(0, 0, targetSize, targetSize);
        RectF rectF = new RectF(dst);

        canvas.drawRoundRect(rectF, cornerRadius, cornerRadius, paint);
        paint.setXfermode(new PorterDuffXfermode(PorterDuff.Mode.SRC_IN));
        canvas.drawBitmap(bitmap, src, dst, paint);

        return output;
    }
}
