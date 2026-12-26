package com.knoxsolar.app;

import android.app.Application;
import android.util.Log;

public class KnoxApplication extends Application {

    @Override
    public void onCreate() {
        super.onCreate();
        Push.createChannel(this);
        // Android starts this process just to deliver a push, so Firebase has to be ready here.
        try {
            Push.start(this);
        } catch (RuntimeException e) {
            Log.w("KnoxSolar", "Push could not start", e);
        }
    }
}
