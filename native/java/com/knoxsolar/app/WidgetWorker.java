package com.knoxsolar.app;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.annotation.NonNull;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

/** Asks the planner for the current state every 15 minutes (the shortest Android allows) and redraws the widget. */
public class WidgetWorker extends Worker {

    static final String PERIODIC = "widget";

    public WidgetWorker(@NonNull Context c, @NonNull WorkerParameters p) {
        super(c, p);
    }

    private static Constraints online() {
        return new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build();
    }

    static void schedule(Context c) {
        WorkManager.getInstance(c).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP, new PeriodicWorkRequest.Builder(WidgetWorker.class, 15, TimeUnit.MINUTES).setConstraints(online()).build());
    }

    static void now(Context c) {
        WorkManager.getInstance(c).enqueueUniqueWork("widget-now", ExistingWorkPolicy.REPLACE, new OneTimeWorkRequest.Builder(WidgetWorker.class).setConstraints(online()).build());
    }

    @NonNull
    @Override
    public Result doWork() {
        Context c = getApplicationContext();
        boolean ok = fetch(c);
        StatusWidget.paintAll(c); // also turns an old reading grey when the planner cannot be reached
        return ok || getRunAttemptCount() >= 2 ? Result.success() : Result.retry();
    }

    static boolean fetch(Context c) {
        SharedPreferences p = WidgetState.prefs(c);
        String url = p.getString("url", null);
        if (url == null) return true;
        HttpURLConnection h = null;
        try {
            h = (HttpURLConnection) new URL(url + "/api/now").openConnection();
            h.setConnectTimeout(15_000);
            h.setReadTimeout(45_000);
            h.setInstanceFollowRedirects(false); // never hand the session to another site
            h.setRequestProperty("Authorization", "Bearer " + p.getString("token", ""));
            if (h.getResponseCode() == 401) { // signed out or account deleted: show nothing old
                p.edit().clear().apply();
                return true;
            }
            if (h.getResponseCode() != 200) return false;
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            try (InputStream in = h.getInputStream()) {
                byte[] buf = new byte[4096];
                for (int n; (n = in.read(buf)) > 0 && out.size() < 65_536; ) out.write(buf, 0, n);
            }
            JSONObject j = new JSONObject(out.toString("UTF-8"));
            if (j.isNull("source")) return true;
            p.edit()
                .putString("source", j.getString("source"))
                .putInt("percent", j.isNull("battPct") ? -1 : Math.max(0, Math.min(100, (int) Math.round(j.getDouble("battPct")))))
                .putString("time", WidgetState.clock(j.getString("time")))
                .putLong("readingAt", System.currentTimeMillis() - j.optLong("ageMin", 0) * 60_000L)
                .apply();
            return true;
        } catch (Exception e) {
            return false;
        } finally {
            if (h != null) h.disconnect();
        }
    }
}
