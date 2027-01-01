package com.tishuashua.app;

import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.provider.MediaStore;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient.FileChooserParams;
import android.webkit.WebView;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/** 文件只经系统选择器或分享授权传递。外部分享需在界面上再次点选，绝不自动上传。 */
final class StudyFiles {
    private static final int PICK = 1001, SAVE = 1002, CAMERA = 1003;
    private final MainActivity app;
    private ValueCallback<Uri[]> chooser;
    private Uri camera;
    private boolean saving;
    private Uri[] shared;
    private String export, notice;
    private volatile String text;
    volatile boolean acceptShared;

    StudyFiles(MainActivity app) { this.app = app; }

    private static Uri[] checked(List<Uri> files) {
        if (files.isEmpty() || files.size()>12) return null;
        for (Uri uri : files) {
            if (uri==null || !"content".equals(uri.getScheme()) ||
                    CaptureProvider.AUTHORITY.equals(uri.getAuthority())) return null;
        }
        return files.toArray(new Uri[0]);
    }

    private static Uri[] selected(Intent data) {
        ArrayList<Uri> files = new ArrayList<>();
        ClipData clips = data.getClipData();
        if (clips!=null && clips.getItemCount()<=12) {
            for (int i=0;i<clips.getItemCount();i++) files.add(clips.getItemAt(i).getUri());
        } else if (clips==null && data.getData()!=null) files.add(data.getData());
        return checked(files);
    }

    void receive(Intent intent) {
        String action = intent.getAction();
        if (OverviewWidget.ACTION.equals(action)) { notice="today"; return; }
        if (PracticeWidget.ACTION.equals(action)) { notice="quick"; return; }
        boolean multiple = Intent.ACTION_SEND_MULTIPLE.equals(action);
        if (!multiple && !Intent.ACTION_SEND.equals(action)) return;
        clear();
        try {
            if (multiple) {
                ArrayList<Uri> items = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                shared = items==null ? selected(intent) : checked(items);
            } else {
                Uri uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (uri!=null) shared=checked(java.util.Collections.singletonList(uri));
                else if (intent.hasExtra(Intent.EXTRA_TEXT)) {
                    String value=intent.getStringExtra(Intent.EXTRA_TEXT);
                    if (value!=null && value.length()<=300000) text=value;
                } else shared=selected(intent);
            }
            if (shared!=null) notice="files";
            else if (text!=null) notice="text";
            else app.toast("请选择一份题库或最多 12 张图片");
        } catch (RuntimeException e) { clear(); app.toast("本次分享无法读取"); }
    }

    void deliver(WebView web) {
        if (notice==null) return;
        web.evaluateJavascript("window.tssInbox&&window.tssInbox('"+notice+"',"+(shared==null?0:shared.length)+")",null);
        notice=null;
    }

    String text() { return text; }
    void clear() { acceptShared=false; shared=null; text=null; notice=null; }

    void pick(ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (chooser!=null) { callback.onReceiveValue(null); return; }
        if (acceptShared) {
            callback.onReceiveValue(shared);
            clear();
            return;
        }
        chooser=callback;
        String[] types=params.getAcceptTypes();
        String type=types!=null && types.length==1 ? types[0] : "";
        boolean image="image/*".equalsIgnoreCase(type), audio="audio/*".equalsIgnoreCase(type);
        try {
            if (image && params.isCaptureEnabled()) {
                CaptureProvider.clear(app);
                camera=CaptureProvider.create(app);
                Intent capture=new Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                        .putExtra(MediaStore.EXTRA_OUTPUT,camera)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION|Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                capture.setClipData(ClipData.newRawUri("题目照片",camera));
                app.startActivityForResult(capture,CAMERA);
            } else {
                Intent open=new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType(image||audio ? type : "*/*")
                        .putExtra(Intent.EXTRA_ALLOW_MULTIPLE,params.getMode()==FileChooserParams.MODE_OPEN_MULTIPLE);
                if (audio) open.putExtra(Intent.EXTRA_LOCAL_ONLY,true);
                app.startActivityForResult(open,PICK);
            }
        } catch (Exception e) {
            finish(null);
            app.toast(image?"无法拍摄或选择图片，请检查相机和相册是否可用":"无法打开系统文件选择器");
        }
    }

    private void finish(Uri[] uris) {
        if (camera!=null) app.revokeUriPermission(camera,Intent.FLAG_GRANT_READ_URI_PERMISSION|Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        camera=null;
        ValueCallback<Uri[]> current=chooser;
        chooser=null;
        if (current!=null) current.onReceiveValue(uris);
    }

    void share(String value) {
        if (value==null || value.length()>120000) { app.toast("内容过长，请改用保存文件"); return; }
        try {
            Intent send=new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT,value);
            app.startActivity(Intent.createChooser(send,"选择分享对象"));
        } catch (RuntimeException e) { app.toast("未找到可用的分享应用"); }
    }

    void save(String value) {
        if (saving) return;
        saving=true;
        export=value;
        Intent intent=new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType(value==null?"text/csv":"text/plain")
                .putExtra(Intent.EXTRA_TITLE,value==null?"题刷刷导入模板.csv":"题刷刷复习卡.txt");
        try { app.startActivityForResult(intent,SAVE); }
        catch (RuntimeException e) { saving=false; export=null; app.toast("无法打开系统文件选择器"); }
    }

    private void write(Uri uri,String value) {
        new Thread(()->{
            HttpURLConnection c=null;
            try {
                if (value==null) {
                    c=app.connection("/api/import/template",5000);
                    if (c.getResponseCode()!=200) throw new java.io.IOException();
                }
                try (OutputStream output=app.getContentResolver().openOutputStream(uri,"wt")) {
                    if (output==null) throw new java.io.IOException();
                    if (value!=null) output.write(value.getBytes(StandardCharsets.UTF_8));
                    else try (InputStream in=c.getInputStream()) {
                        byte[] buf=new byte[8192];
                        int n;
                        while ((n=in.read(buf))!=-1) output.write(buf,0,n);
                    }
                }
                app.runOnUiThread(()->app.toast(value==null?"模板已保存":"复习卡已保存"));
            } catch (Exception e) { app.runOnUiThread(()->app.toast("未能保存，请重新选择位置")); }
            finally { if (c!=null) c.disconnect(); }
        },"save-study").start();
    }

    boolean result(int request,int result,Intent data) {
        boolean ok=result==Activity.RESULT_OK;
        if (request==PICK || request==CAMERA) {
            Uri[] uris=null;
            if (ok && request==CAMERA && camera!=null) uris=new Uri[]{camera};
            if (ok && request==PICK && data!=null) uris=selected(data);
            finish(uris);
            if (ok && uris==null) app.toast("没有可用文件，请一次选择不超过 12 张图片");
        } else if (request==SAVE) {
            if (!saving) return true;
            saving=false;
            Uri uri=ok && data!=null?data.getData():null;
            if (uri!=null && "content".equals(uri.getScheme())) write(uri,export);
            export=null;
        } else return false;
        return true;
    }

    void close() {
        finish(null);
        clear();
        CaptureProvider.clear(app);
    }
}
