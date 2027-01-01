package com.tishuashua.app;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.util.Base64;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Locale;

/** 迁移文件分片写入应用缓存，再由用户通过系统文档选择器指定保存位置。 */
final class ArchiveWriter {
    private static final int SAVE=1042;
    private final MainActivity app;
    private File temporary;
    private FileOutputStream stream;
    private int remaining;
    private String title;
    private boolean selecting;

    ArchiveWriter(MainActivity activity) {app=activity;}

    synchronized boolean begin(String name,int size) {
        if (temporary!=null || name==null || name.length()>112 || size<=0 || size>120*1024*1024
                || name.contains("/") || name.contains("\\") || name.startsWith(".")
                || !name.toLowerCase(Locale.ROOT).matches(".+\\.(tssbackup|mp3|m4a|wav|ogg|opus|aac|flac|webm)"))return false;
        try {
            File cache=app.getCacheDir();
            if (cache.getUsableSpace()<size+1024L*1024) return false;
            temporary=File.createTempFile("tss-export-", ".tmp",cache);
            stream=new FileOutputStream(temporary);
            title=name;
            remaining=size;
            return true;
        } catch(IOException|RuntimeException e) {cancel();return false;}
    }

    synchronized boolean append(String data){
        if (stream==null || data==null || data.length()>262144)return false;
        try {
            byte[] block=Base64.decode(data,Base64.NO_WRAP);
            if (block.length>remaining || block.length==0) return false;
            stream.write(block);
            remaining-=block.length;
            return true;
        } catch(IOException|RuntimeException e){cancel();return false;}
    }

    synchronized boolean save(){
        if (stream==null || remaining!=0 || selecting)return false;
        try {stream.close();stream=null;}
        catch(IOException e){cancel();return false;}
        selecting=true;
        Intent pick=new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE,title);
        app.runOnUiThread(()->{
            try {app.startActivityForResult(pick,SAVE);}
            catch(RuntimeException e){cancel();app.archiveDone(-1);}
        });
        return true;
    }

    synchronized boolean result(int request,int result,Intent data){
        if (request!=SAVE)return false;
        if (!selecting || temporary==null)return true;
        Uri uri=result==Activity.RESULT_OK && data!=null?data.getData():null;
        if(uri==null || !"content".equals(uri.getScheme()) || CaptureProvider.AUTHORITY.equals(uri.getAuthority())){
            cancel();app.archiveDone(0);return true;
        }
        File file=temporary;
        selecting=false;
        temporary=null;
        new Thread(()->{
            int status=-1;
            try(FileInputStream input=new FileInputStream(file);
                OutputStream output=app.getContentResolver().openOutputStream(uri,"wt")){
                if(output==null)throw new IOException();
                byte[] buf=new byte[64*1024];
                int n;
                while((n=input.read(buf))!=-1)output.write(buf,0,n);
                output.flush();
                status=1;
            } catch(IOException|RuntimeException e){status=-1;}
            finally{file.delete();}
            app.archiveDone(status);
        },"tss-save-archive").start();
        return true;
    }

    synchronized void cancel(){
        if (stream!=null)try{stream.close();}catch(IOException ignored){}
        if (temporary!=null)temporary.delete();
        temporary=null;stream=null;selecting=false;
    }
}
