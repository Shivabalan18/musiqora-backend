package com.spotify.offline;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * Handles lockscreen and notification media playback actions (Prev, Play/Pause, Next)
 * via BroadcastReceiver to prevent ForegroundServiceStartNotAllowedException on Android 12+ (API 31+).
 */
public class MediaNotificationReceiver extends BroadcastReceiver {
    private static final String TAG = "MediaNotifReceiver";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (action == null) return;

        Log.d(TAG, "Received media notification action: " + action);

        DynamicIslandService service = DynamicIslandService.getInstance();
        if (service != null) {
            service.handlePlaybackAction(action);
        } else {
            if (DynamicIslandService.ACTION_TOGGLE_PLAY.equals(action)) {
                MainActivity.sendPlaybackCommand("TOGGLE_PLAY");
            } else if (DynamicIslandService.ACTION_NEXT.equals(action)) {
                MainActivity.sendPlaybackCommand("NEXT");
            } else if (DynamicIslandService.ACTION_PREV.equals(action)) {
                MainActivity.sendPlaybackCommand("PREV");
            } else if ("ACTION_PAUSE".equals(action)) {
                MainActivity.sendPlaybackCommand("PAUSE");
            } else if ("ACTION_PLAY".equals(action)) {
                MainActivity.sendPlaybackCommand("PLAY");
            }
        }
    }
}
