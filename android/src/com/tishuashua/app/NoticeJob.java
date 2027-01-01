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
import java.util.HashSet;
import java.util.Set;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

/** 公告通知单独征得同意，仅读取固定来源的公开内容。前台由长轮询更新首页。 */
public final class NoticeJob extends JobService {
    static final String ACTION="com.tishuashua.app.NOTICES";
    private static final String CHANNEL="app_notices_v1";
    private static final String ENDPOINT="https://akun.uno/tishuashua/api/cloud/notices";
    private static final int JOB=73067, ALERT=73068, LIMIT=256*1024;
    static volatile boolean foreground;
    private volatile int generation;
    private volatile HttpsURLConnection connection;
    private final Handler main=new Handler(Looper.getMainLooper());

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("public_notices", MODE_PRIVATE);
    }
    static boolean allowed(Context c){
        NotificationManager nm=c.getSystemService(NotificationManager.class);
        if(nm==null||!nm.areNotificationsEnabled())return false;
        if(Build.VERSION.SDK_INT>=26){
            NotificationChannel channel=nm.getNotificationChannel(CHANNEL);
            if(channel!=null&&channel.getImportance()==NotificationManager.IMPORTANCE_NONE)return false;
        }
        return true;
    }
    static boolean enabled(Context c){
        return prefs(c).getBoolean("enabled",false)&&allowed(c);
    }
    static void restore(Context c){
        if(!enabled(c))return;
        try{
            JobScheduler scheduler=c.getSystemService(JobScheduler.class);
            if(scheduler!=null&&scheduler.getPendingJob(JOB)==null)set(c,true);
        }catch(RuntimeException ignored){}
    }
    static boolean set(Context c,boolean on){
        try{
            JobScheduler scheduler=c.getSystemService(JobScheduler.class);
            NotificationManager nm=c.getSystemService(NotificationManager.class);
            if(!on){
                prefs(c).edit().putBoolean("enabled",false).apply();
                if(scheduler!=null)scheduler.cancel(JOB);
                if(nm!=null)nm.cancel(ALERT);
                return true;
            }
            if(!allowed(c)||scheduler==null||nm==null)return false;
            if(Build.VERSION.SDK_INT>=26){
                NotificationChannel ch=new NotificationChannel(CHANNEL,"题刷刷公告",NotificationManager.IMPORTANCE_DEFAULT);
                ch.setDescription("考试安排、维护和站内消息。");
                nm.createNotificationChannel(ch);
            }
            JobInfo job=new JobInfo.Builder(JOB,new ComponentName(c,NoticeJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(60L*60*1000).setPersisted(true).build();
            if(scheduler.schedule(job)!=JobScheduler.RESULT_SUCCESS)return false;
            prefs(c).edit().putBoolean("enabled",true).apply();
            return true;
        }catch(RuntimeException ignored){return false;}
    }
    private static Set<String> known(Context c){
        return new HashSet<>(prefs(c).getStringSet("known",new HashSet<>()));
    }
    static void seen(Context c,String key){
        if(key==null||!key.matches("[0-9]{1,18}-[0-9]{1,18}"))return;
        Set<String> keys=known(c);
        if(keys.size()>=180&&!keys.contains(key))keys.clear();
        keys.add(key);
        prefs(c).edit().putStringSet("known",keys).apply();
        if(key.equals(prefs(c).getString("last",""))){
            NotificationManager nm=c.getSystemService(NotificationManager.class);
            if(nm!=null)nm.cancel(ALERT);
        }
    }
    @Override public boolean onStartJob(JobParameters job){
        if(!enabled(this)||foreground)return false;
        int id=++generation;
        new Thread(()->{
            JSONObject raw=null;
            try{raw=read(job,id);}catch(Exception ignored){}
            final JSONObject data=raw;
            main.post(()->{
                if(generation!=id)return;
                try{if(data!=null&&enabled(this)&&!foreground)announce(data);}
                catch(Exception ignored){}
                finally{jobFinished(job,false);}
            });
        },"notice-fetch").start();
        return true;
    }
    private JSONObject read(JobParameters job,int id)throws Exception{
        URL url=new URL(ENDPOINT);
        Network n=Build.VERSION.SDK_INT>=28?job.getNetwork():null;
        HttpsURLConnection c=(HttpsURLConnection)(n==null?url.openConnection():n.openConnection(url));
        connection=c;
        try{
            if(generation!=id)return null;
            c.setUseCaches(false);
            c.setInstanceFollowRedirects(false);
            c.setReadTimeout(10000);
            c.setConnectTimeout(9000);
            if(c.getResponseCode()!=200||c.getContentLength()>LIMIT)return null;
            try(InputStream in=c.getInputStream();ByteArrayOutputStream out=new ByteArrayOutputStream()){
                byte[] buf=new byte[4096];int size;
                while((size=in.read(buf))!=-1){
                    if(generation!=id||out.size()+size>LIMIT)return null;
                    out.write(buf,0,size);
                }
                return new JSONObject(new String(out.toByteArray(),StandardCharsets.UTF_8));
            }
        }finally{if(connection==c)connection=null;c.disconnect();}
    }
    @SuppressWarnings("deprecation")
    private void announce(JSONObject data)throws Exception{
        JSONArray items=data.getJSONArray("items");long now=data.getLong("server_time");
        if(items.length()>20||now<1)return;
        Set<String> old=known(this),live=new HashSet<>();
        String key="",title="",body="";int count=0;long until=0;
        for(int i=0;i<items.length();i++){
            JSONObject v=items.getJSONObject(i);long end=v.getLong("ends");
            if(v.getLong("starts")>now||end<=now)continue;
            String k=v.getLong("id")+"-"+v.getLong("revision");
            if(!k.matches("[0-9]{1,18}-[0-9]{1,18}")||!live.add(k)||old.contains(k))continue;
            if(v.getString("title").length()>120||v.getString("body").length()>4000)continue;
            if(count++==0){key=k;title=v.getString("title");body=v.getString("body");until=end;}
        }
        NotificationManager nm=getSystemService(NotificationManager.class);
        if(nm==null)return;
        if(count==0){if(!live.contains(prefs(this).getString("last","")))nm.cancel(ALERT);return;}
        Intent open=new Intent(this,MainActivity.class).setAction(ACTION)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP|Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent tap=PendingIntent.getActivity(this,ALERT,open,PendingIntent.FLAG_IMMUTABLE|PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder b=Build.VERSION.SDK_INT>=26?new Notification.Builder(this,CHANNEL):new Notification.Builder(this);
        b.setSmallIcon(R.drawable.ic_release).setContentTitle(title)
            .setContentText(count>1?"共 "+count+" 条新公告，轻触查看":body)
            .setColor(0xff196aff).setAutoCancel(true).setOnlyAlertOnce(true).setContentIntent(tap);
        if(Build.VERSION.SDK_INT>=26)b.setTimeoutAfter(Math.min(86400L,until-now)*1000L);
        nm.notify(ALERT,b.build());
        prefs(this).edit().putStringSet("known",live).putString("last",key).apply();
    }
    @Override public boolean onStopJob(JobParameters job){
        generation++;
        HttpsURLConnection c=connection;
        if(c!=null)new Thread(c::disconnect,"notice-cancel").start();
        return true;
    }
}
