package com.tishuashua.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Network;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** 系统按联网状况调度。任务只获取固定站点的公开版本清单，不启动 WebView 或本机题库服务。 */
public final class ReleaseJob extends JobService {
    private static final String ENDPOINT = "https://akun.uno/tishuashua/api/cloud/update?platform=android";
    private static final String CHANNEL = "app_releases";
    private static final int JOB = 73065;
    private static final int ALERT = 73066;
    static final String ACTION = "com.tishuashua.app.RELEASE";
    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile int generation;
    private volatile HttpsURLConnection connection;

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("app_releases", MODE_PRIVATE);
    }

    static boolean allowed(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm == null || !nm.areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = nm.getNotificationChannel(CHANNEL);
            if (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE) return false;
        }
        return true;
    }

    static boolean enabled(Context c) {
        return prefs(c).getBoolean("enabled", false) && allowed(c);
    }

    static void restore(Context c) {
        if (!enabled(c)) return;
        try {
            JobScheduler scheduler = c.getSystemService(JobScheduler.class);
            if (scheduler != null && scheduler.getPendingJob(JOB) == null) set(c, true);
        } catch (RuntimeException ignored) { }
    }

    static boolean set(Context c, boolean value) {
        if (!value) prefs(c).edit().putBoolean("enabled",false).apply();
        try {
            JobScheduler scheduler = c.getSystemService(JobScheduler.class);
            NotificationManager nm = c.getSystemService(NotificationManager.class);
            if (scheduler == null || nm == null) return false;
            if (!value) {
                scheduler.cancel(JOB);
                nm.cancel(ALERT);
                return true;
            }
            if (!allowed(c)) return false;
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel channel = new NotificationChannel(CHANNEL, "应用更新", NotificationManager.IMPORTANCE_DEFAULT);
                channel.setDescription("有新版本时提醒，每个版本只通知一次。");
                channel.setShowBadge(false);
                nm.createNotificationChannel(channel);
            }
            JobInfo job = new JobInfo.Builder(JOB,new ComponentName(c, ReleaseJob.class))
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPeriodic(6L * 60 * 60 * 1000)
                    .setPersisted(true).build();
            if (scheduler.schedule(job) != JobScheduler.RESULT_SUCCESS) return false;
            prefs(c).edit().putBoolean("enabled",true).apply();
            return true;
        } catch (RuntimeException ex) { return false; }
    }

    static void seen(Context c, int version) {
        if (version > prefs(c).getInt("seen",0)) prefs(c).edit().putInt("seen",version).apply();
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm!=null) nm.cancel(ALERT);
    }

    @Override public boolean onStartJob(JobParameters params) {
        if (!enabled(this)) return false;
        final int id=++generation;
        new Thread(() -> {
            JSONObject data=null;
            try { data=read(params,id); } catch (Exception ignored) { }
            final JSONObject manifest=data;
            main.post(() -> {
                if (id!=generation) return;
                try {
                    if (manifest!=null && enabled(this)) announce(manifest);
                } catch (Exception ignored) { }
                finally { jobFinished(params,false); }
            });
        },"release-check").start();
        return true;
    }

    private JSONObject read(JobParameters params,int id) throws Exception {
        URL url=new URL(ENDPOINT);
        Network net=Build.VERSION.SDK_INT>=28 ? params.getNetwork() : null;
        HttpsURLConnection conn=(HttpsURLConnection)(net==null?url.openConnection():net.openConnection(url));
        connection=conn;
        try {
            if (id!=generation) return null;
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setRequestProperty("X-TSS-Version",String.valueOf(getPackageManager().getPackageInfo(getPackageName(),0).versionCode));
            conn.setConnectTimeout(9000);
            conn.setReadTimeout(10000);
            if (conn.getResponseCode()!=200 || conn.getContentLength()>16384) return null;
            try(InputStream in=conn.getInputStream(); ByteArrayOutputStream out=new ByteArrayOutputStream()){
                byte[] buffer=new byte[2048];
                int size;
                while((size=in.read(buffer))!=-1){
                    if (out.size()+size>16384 || id!=generation) return null;
                    out.write(buffer,0,size);
                }
                return new JSONObject(new String(out.toByteArray(), StandardCharsets.UTF_8));
            }
        } finally {
            if(connection==conn)connection=null;
            conn.disconnect();
        }
    }

    @SuppressWarnings("deprecation")
    private void announce(JSONObject release) throws Exception {
        int code=release.getInt("code");
        int installed=getPackageManager().getPackageInfo(getPackageName(),0).versionCode;
        String version=release.getString("version");
        int minimum=release.optInt("min_code",0);
        if(minimum<0||minimum>code)return;
        boolean required=minimum>installed;
        String seenKey=required?"seenRequired":"seen";
        if(!release.optBoolean("notify",false)||code<=installed||code<=prefs(this).getInt(seenKey,0)
                ||!version.matches("[0-9]{1,5}\\.[0-9]{1,5}\\.[0-9]{1,5}")) return;
        JSONObject apk=release.getJSONObject("android");
        if(apk.getLong("bytes")<=0 || !apk.getString("sha256").matches("[0-9a-fA-F]{64}"))return;
        String body=release.getJSONArray("notes").optString(0,"点按查看本次更新");
        Intent open=new Intent(this,MainActivity.class).setAction(ACTION)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP|Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent tap=PendingIntent.getActivity(this,ALERT,open,PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder=Build.VERSION.SDK_INT>=26 ? new Notification.Builder(this,CHANNEL) : new Notification.Builder(this);
        Notification note=builder.setSmallIcon(R.drawable.ic_release)
            .setContentTitle(required?"请更新题刷刷至 "+version:"题刷刷 "+version+" 已发布").setContentText(body)
            .setColor(0xff196aff).setAutoCancel(true).setOnlyAlertOnce(true)
            .setContentIntent(tap).build();
        getSystemService(NotificationManager.class).notify(ALERT,note);
        prefs(this).edit().putInt(seenKey,code).putInt("seen",code).apply();
    }

    @Override public boolean onStopJob(JobParameters params) {
        generation++;
        final HttpsURLConnection conn=connection;
        if(conn!=null)new Thread(conn::disconnect,"release-cancel").start();
        return true;
    }
}
