package com.knoxsolar.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import com.google.firebase.FirebaseApp;
import com.google.firebase.FirebaseOptions;

/**
 * Starts Firebase from settings the PC planner supplied, instead of a google-services.json
 * compiled into the app. That way one APK works with any owner's Firebase project.
 */
final class Push {

    static final String CHANNEL = "solar-alerts";
    private static final String PREFS = "push";

    private Push() {}

    static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static void createChannel(Context c) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Solar alerts", NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription("WAPDA use, battery and overload warnings");
        c.getSystemService(NotificationManager.class).createNotificationChannel(ch);
    }

    /** Start Firebase if the owner has turned push on. Must run before any message is handled. */
    static boolean start(Context c) {
        SharedPreferences p = prefs(c);
        String appId = p.getString("appId", null);
        if (appId == null) return false;
        FirebaseOptions wanted = new FirebaseOptions.Builder()
            .setApplicationId(appId)
            .setApiKey(p.getString("apiKey", ""))
            .setProjectId(p.getString("projectId", ""))
            .setGcmSenderId(p.getString("senderId", ""))
            .build();
        for (FirebaseApp app : FirebaseApp.getApps(c)) {
            if (!FirebaseApp.DEFAULT_APP_NAME.equals(app.getName())) continue;
            if (app.getOptions().equals(wanted)) return true;
            app.delete(); // the PC now uses another Firebase project
        }
        FirebaseApp.initializeApp(c, wanted);
        return true;
    }
}
