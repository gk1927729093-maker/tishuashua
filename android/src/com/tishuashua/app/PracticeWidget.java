package com.tishuashua.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.widget.RemoteViews;

/** 桌面只展示固定入口，不读取题库名称、错题数或学习内容。 */
public final class PracticeWidget extends AppWidgetProvider {
    static final String ACTION = "com.tishuashua.app.QUICK_PRACTICE";
    @Override public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        Intent intent = new Intent(context, MainActivity.class).setAction(ACTION);
        PendingIntent quick = PendingIntent.getActivity(context, 0, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        RemoteViews widget = new RemoteViews(context.getPackageName(), R.layout.quick_practice);
        widget.setOnClickPendingIntent(R.id.quick_start, quick);
        manager.updateAppWidget(ids, widget);
    }
}
