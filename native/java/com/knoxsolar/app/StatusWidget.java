package com.knoxsolar.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.os.Bundle;
import android.widget.RemoteViews;
import androidx.work.WorkManager;

/** Home-screen widget: what the house runs on, and the battery level. Tap it to open the app. */
public class StatusWidget extends AppWidgetProvider {

    @Override
    public void onUpdate(Context c, AppWidgetManager m, int[] ids) {
        for (int id : ids) paint(c, m, id);
        WidgetWorker.schedule(c);
        WidgetWorker.now(c);
    }

    @Override
    public void onAppWidgetOptionsChanged(Context c, AppWidgetManager m, int id, Bundle options) {
        paint(c, m, id);
    }

    @Override
    public void onDisabled(Context c) {
        WorkManager.getInstance(c).cancelUniqueWork(WidgetWorker.PERIODIC);
    }

    static int[] ids(Context c) {
        return AppWidgetManager.getInstance(c).getAppWidgetIds(new ComponentName(c, StatusWidget.class));
    }

    static void paintAll(Context c) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        for (int id : ids(c)) paint(c, m, id);
    }

    private static void paint(Context c, AppWidgetManager m, int id) {
        Bundle o = m.getAppWidgetOptions(id);
        boolean wide = c.getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE;
        int w = o.getInt(wide ? AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH : AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0);
        int h = o.getInt(wide ? AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT : AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 0);
        WidgetState s = WidgetState.load(c);
        RemoteViews v = new RemoteViews(c.getPackageName(), R.layout.status_widget);
        v.setImageViewBitmap(R.id.picture, WidgetArt.draw(c, s, w > 0 ? Math.min(w, 420) : 160, h > 0 ? Math.min(h, 300) : 110));
        v.setContentDescription(R.id.picture, s.spoken());
        v.setOnClickPendingIntent(R.id.widget, PendingIntent.getActivity(c, 1, new Intent(c, MainActivity.class), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        m.updateAppWidget(id, v);
    }
}
