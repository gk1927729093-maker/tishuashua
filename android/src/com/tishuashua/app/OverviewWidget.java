package com.tishuashua.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.widget.RemoteViews;

import java.util.Calendar;

/** 只接收本机汇总数字。不开启详情时，桌面保留两个固定入口。 */
public final class OverviewWidget extends AppWidgetProvider {
    static final String ACTION = "com.tishuashua.app.TODAY";
    private static final String STORE = "study_overview";

    private static int dateStamp() {
        Calendar d = Calendar.getInstance();
        return d.get(Calendar.YEAR) * 10000 + (d.get(Calendar.MONTH) + 1) * 100 + d.get(Calendar.DAY_OF_MONTH);
    }

    private static PendingIntent open(Context ctx, String action) {
        Intent i = new Intent(ctx, MainActivity.class).setAction(action);
        return PendingIntent.getActivity(ctx, 0, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static void update(Context ctx, boolean enabled, int minutes, int days, int seen, int pending, int passed) {
        SharedPreferences data = ctx.getSharedPreferences(STORE, Context.MODE_PRIVATE);
        SharedPreferences.Editor edit = data.edit().clear();
        if (enabled && minutes >= 0 && minutes <= 1440 && days >= -1 && days <= 36525
                && seen >= 0 && pending >= 0 && passed >= 0) {
            edit.putInt("day", dateStamp()).putInt("minutes", minutes).putInt("days", days)
                    .putInt("seen", seen).putInt("pending", pending).putInt("passed", passed);
        }
        edit.apply();
        AppWidgetManager manager = AppWidgetManager.getInstance(ctx);
        if (manager == null) return;
        int[] ids = manager.getAppWidgetIds(new ComponentName(ctx, OverviewWidget.class));
        render(ctx, manager, ids);
    }

    private static void render(Context ctx, AppWidgetManager manager, int[] ids) {
        if (ids.length == 0) return;
        RemoteViews widget = new RemoteViews(ctx.getPackageName(), R.layout.study_overview);
        widget.setOnClickPendingIntent(R.id.today_open, open(ctx, ACTION));
        widget.setOnClickPendingIntent(R.id.today_quick, open(ctx, PracticeWidget.ACTION));
        SharedPreferences data = ctx.getSharedPreferences(STORE, Context.MODE_PRIVATE);
        int stamp = data.getInt("day", 0);
        if (stamp == dateStamp()) {
            int days = data.getInt("days", -1);
            int minutes = data.getInt("minutes", 0);
            String when = days < 0 ? "今日备考" : days == 0 ? "今天考试" : "距考试 " + days + " 天";
            widget.setTextViewText(R.id.today_label, "题刷刷   ·   " + when);
            widget.setTextViewText(R.id.today_remaining, minutes > 0 ? "还可学 " + minutes + " 分钟" : "今日时长已完成");
            widget.setTextViewText(R.id.today_summary, "看过 " + data.getInt("seen", 0)
                    + "   待背 " + data.getInt("pending", 0) + "   通过 " + data.getInt("passed", 0));
        } else {
            // 桌面可能复用旧视图，关闭摘要和跨日时需明确覆盖所有带个人数据的字段。
            widget.setTextViewText(R.id.today_label, ctx.getString(R.string.app_name));
            widget.setTextViewText(R.id.today_remaining, ctx.getString(R.string.today_default));
            widget.setTextViewText(R.id.today_summary, ctx.getString(
                    stamp == 0 ? R.string.today_hint : R.string.today_refresh));
        }
        manager.updateAppWidget(ids, widget);
    }

    @Override public void onUpdate(Context ctx, AppWidgetManager manager, int[] ids) {
        render(ctx, manager, ids);
    }
}
