package com.tishuashua.app;

import android.animation.ValueAnimator;
import android.annotation.TargetApi;
import android.app.Activity;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.database.ContentObserver;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.animation.PathInterpolator;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

/** 系统负责窗口、手势和文件选择，练习数据由本机服务保存在原数据库中。 */
public final class MainActivity extends Activity {
    private static final int PORT = 38765;
    private static final String BASE = "http://127.0.0.1:" + PORT;
    private static final int ALERT_PERMISSION = 1017;
    private boolean releaseIntent,noticeIntent;
    private static final int NOTICE_PERMISSION = 1018;
    private static final int MATCH = ViewGroup.LayoutParams.MATCH_PARENT;

    private FrameLayout root;
    private LinearLayout welcome;
    private TextView title, message;
    private Button retry;
    private WebView web;
    private StudySpeech speech;
    private boolean immersive;
    private final StudyFiles files=new StudyFiles(this);
    private final ArchiveWriter archives=new ArchiveWriter(this);
    private volatile Process server;
    private volatile boolean closed;
    private boolean starting, pageReady, failed;
    private boolean contentReady, insetsReady, drawRequested;
    private boolean foreground, reconnectNeeded;
    private long lastReconnect;
    private String version;
    private int top, bottom, left, right;
    private int loadId, pageGeneration;
    private Object backCallback;
    private boolean backPending, backGestureActive, backProgressPosted, motionObserverRegistered;
    private int backRequestId, backEdge;
    private float backProgress;

    private final ContentObserver motionObserver = new ContentObserver(new Handler(Looper.getMainLooper())) {
        @Override public void onChange(boolean selfChange) {
            if (closed) return;
            if (reducedMotion()) stopBackPreview(true);
            pushDisplay();
        }
    };

    private final Runnable sendBackProgress = () -> {
        backProgressPosted = false;
        if (closed || !pageReady || !backGestureActive) return;
        web.evaluateJavascript("if(typeof window.tssBackProgress==='function')window.tssBackProgress("
                + backProgress + "," + backEdge + ")", null);
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        releaseIntent=state==null && ReleaseJob.ACTION.equals(getIntent().getAction());
        noticeIntent=state==null&&NoticeJob.ACTION.equals(getIntent().getAction());
        if (state==null) files.receive(getIntent());
        NoticeJob.restore(this);
        ReleaseJob.restore(this);
        try {
            version = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception ex) {
            version = "3.6.0";
        }
        if (version == null || version.trim().isEmpty()) version = "3.6.0";
        root = new FrameLayout(this);
        buildWelcome();
        setContentView(root);
        // 让本机服务初始化与 WebView 加载并行。工作线程的结果由主线程在 onCreate 之后接收。
        start();
        web = new WebView(this);
        root.addView(web, 0, new FrameLayout.LayoutParams(MATCH, MATCH));
        configureWindow();
        speech = new StudySpeech(this, () -> {
            if (!closed && pageReady) web.evaluateJavascript(
                    "window.dispatchEvent(new Event('tssspeechend'))", null);
        });
        configureWeb();
        observeMotion();
        installBackCallback();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (NoticeJob.ACTION.equals(intent.getAction())) noticeIntent=true;
        else if (ReleaseJob.ACTION.equals(intent.getAction())) releaseIntent=true;
        else files.receive(intent);
        openEntry();
    }

    private void openEntry() {
        if(!pageReady||!contentReady||closed)return;
        files.deliver(web);
        if(noticeIntent){
            noticeIntent=false;
            web.evaluateJavascript("window.tssOpenNotices&&window.tssOpenNotices()",null);
        }
        if(!releaseIntent)return;
        releaseIntent=false;
        web.evaluateJavascript("window.tssOpenUpdates&&window.tssOpenUpdates()",null);
    }

    private void showNoticeState(String text) {
        if(!closed&&pageReady)web.evaluateJavascript(
            "window.tssNoticeJobChanged&&window.tssNoticeJobChanged("+org.json.JSONObject.quote(text)+")",null);
    }
    private void enableNotices(boolean on){
        if(closed)return;
        if(on&&Build.VERSION.SDK_INT>=33&&
                checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)!=android.content.pm.PackageManager.PERMISSION_GRANTED){
            if(!getPreferences(MODE_PRIVATE).getBoolean("askedNotices",false)||
                    shouldShowRequestPermissionRationale(android.Manifest.permission.POST_NOTIFICATIONS)){
                getPreferences(MODE_PRIVATE).edit().putBoolean("askedNotices",true).apply();
                requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS},NOTICE_PERMISSION);
                return;
            }
        }
        if(on&&!NoticeJob.allowed(this)){
            showNoticeState("请先在系统中允许公告通知，再回来开启提醒。");
            try{
                Intent settings=Build.VERSION.SDK_INT>=26
                    ? new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE,getPackageName())
                    : new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,Uri.fromParts("package",getPackageName(),null));
                startActivity(settings);
            }catch(RuntimeException ignored){}
            return;
        }
        boolean ok=NoticeJob.set(this,on);
        showNoticeState(ok?(on?"已开启公告通知":"已关闭公告通知"):"暂时无法设置，请检查系统通知权限");
    }

    private void showJobState(String text) {
        if(!closed && pageReady)web.evaluateJavascript(
            "window.tssUpdateJobChanged&&window.tssUpdateJobChanged("+org.json.JSONObject.quote(text)+")",null);
    }

    private void enableAlerts(boolean on) {
        if(closed)return;
        if(on && Build.VERSION.SDK_INT>=33 &&
           checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)!=android.content.pm.PackageManager.PERMISSION_GRANTED){
            if(!getPreferences(MODE_PRIVATE).getBoolean("askedUpdates",false) ||
               shouldShowRequestPermissionRationale(android.Manifest.permission.POST_NOTIFICATIONS)){
                getPreferences(MODE_PRIVATE).edit().putBoolean("askedUpdates",true).apply();
                requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS},ALERT_PERMISSION);
                return;
            }
        }
        if(on && !ReleaseJob.allowed(this)){
            showJobState("请在系统中允许通知，再回来开启后台提醒");
            try{
                Intent settings=Build.VERSION.SDK_INT>=26
                    ? new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE,getPackageName())
                    : new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,Uri.fromParts("package",getPackageName(),null));
                startActivity(settings);
            }catch(RuntimeException ignored){}
            return;
        }
        boolean ok=ReleaseJob.set(this,on);
        showJobState(ok?(on?"已开启后台通知":""):"暂时无法设置，请检查系统通知权限");
    }

    @Override public void onRequestPermissionsResult(int request,String[] perms,int[] grants) {
        super.onRequestPermissionsResult(request,perms,grants);
        if(request==NOTICE_PERMISSION){
            if(grants.length>0 && grants[0]==android.content.pm.PackageManager.PERMISSION_GRANTED)enableNotices(true);
            else showNoticeState("未开启系统通知，仍可在公告中心查看");
        }
        if(request==ALERT_PERMISSION){
            if(grants.length>0 && grants[0]==android.content.pm.PackageManager.PERMISSION_GRANTED)enableAlerts(true);
            else showJobState("未允许通知，仍可在 App 内查看更新");
        }
    }

    private int dp(int n) {
        return Math.round(n * getResources().getDisplayMetrics().density);
    }

    private boolean night() {
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
    }

    private void buildWelcome() {
        welcome = new LinearLayout(this);
        welcome.setOrientation(LinearLayout.VERTICAL);
        welcome.setGravity(Gravity.CENTER);
        welcome.setPadding(dp(32), dp(12), dp(32), dp(36));
        welcome.setClickable(true);
        ImageView mark = new ImageView(this);
        mark.setImageResource(R.mipmap.ic_launcher_fg);
        welcome.addView(mark, dp(162), dp(162));
        title = new TextView(this);
        title.setText(R.string.app_name);
        title.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        title.setTextSize(25);
        title.setGravity(Gravity.CENTER);
        title.setPadding(0, 0, 0, 0);
        welcome.addView(title);
        message = new TextView(this);
        message.setTextSize(15);
        message.setLineSpacing(0, 1.25f);
        message.setGravity(Gravity.CENTER);
        message.setPadding(0, dp(10), 0, dp(22));
        welcome.addView(message);
        retry = new Button(this);
        retry.setText("重新加载");
        retry.setTextSize(16);
        retry.setTextColor(Color.WHITE);
        GradientDrawable capsule = new GradientDrawable();
        capsule.setColor(0xff1467f7);
        capsule.setCornerRadius(dp(24));
        retry.setBackground(new RippleDrawable(ColorStateList.valueOf(0x33ffffff), capsule, null));
        retry.setOnClickListener(v -> {
            if (pageReady && reconnectNeeded) {
                lastReconnect = 0;
                resumeService();
            } else start();
        });
        welcome.addView(retry, dp(162), dp(48));
        root.addView(welcome, new FrameLayout.LayoutParams(MATCH, MATCH));
        paintWelcome();
    }

    private void paintWelcome() {
        welcome.setBackgroundColor(getColor(R.color.canvas));
        title.setTextColor(getColor(R.color.ink));
        message.setTextColor(getColor(R.color.secondary));
    }

    private boolean reducedMotion() {
        try {
            if (Settings.Global.getFloat(getContentResolver(), Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f) return true;
        } catch (RuntimeException ignored) { }
        return Build.VERSION.SDK_INT >= 26 && !ValueAnimator.areAnimatorsEnabled();
    }

    private void observeMotion() {
        try {
            getContentResolver().registerContentObserver(
                    Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE), false, motionObserver);
            motionObserverRegistered = true;
        } catch (RuntimeException ignored) { }
    }

    private void showWelcome() {
        welcome.animate().cancel();
        welcome.setAlpha(1f);
        welcome.setVisibility(View.VISIBLE);
    }

    private void hideWelcome() {
        if (closed || !pageReady || failed || reconnectNeeded) return;
        welcome.animate().cancel();
        if (welcome.getVisibility() != View.VISIBLE || reducedMotion()) {
            welcome.setVisibility(View.GONE);
            welcome.setAlpha(1f);
            return;
        }
        welcome.animate().alpha(0f).setDuration(210)
                .setInterpolator(new PathInterpolator(0.2f, 0.8f, 0.2f, 1f))
                .withEndAction(() -> {
                    if (!closed && pageReady && !failed && !reconnectNeeded) welcome.setVisibility(View.GONE);
                    welcome.setAlpha(1f);
                }).start();
    }

    private void configureWindow() {
        Window w = getWindow();
        if (Build.VERSION.SDK_INT >= 30) {
            w.setDecorFitsSystemWindows(false);
            WindowManager.LayoutParams attributes = w.getAttributes();
            attributes.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            w.setAttributes(attributes);
            w.setStatusBarColor(Color.TRANSPARENT);
            w.setNavigationBarColor(Color.TRANSPARENT);
            w.setNavigationBarContrastEnforced(false);
            w.setStatusBarContrastEnforced(false);
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets sys = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                Insets ime = insets.getInsets(WindowInsets.Type.ime());
                int imeHeight = ime.bottom > sys.bottom ? ime.bottom : 0;
                if (v.getPaddingBottom() != imeHeight) v.setPadding(0, 0, 0, imeHeight);
                float density = getResources().getDisplayMetrics().density;
                int nextTop = (int)Math.ceil(sys.top / density);
                // 隐藏手势提示条后，有的系统仍会从底边接管横滑。只避让底边，不占用两侧返回区。
                int gestureBottom = insets.getInsetsIgnoringVisibility(
                        WindowInsets.Type.navigationBars() | WindowInsets.Type.mandatorySystemGestures()
                                | WindowInsets.Type.systemGestures()).bottom;
                int nextBottom = (int)Math.ceil(Math.max(sys.bottom, gestureBottom) / density);
                Configuration layout = getResources().getConfiguration();
                if (nextBottom == 0 && layout.orientation == Configuration.ORIENTATION_PORTRAIT
                        && layout.smallestScreenWidthDp < 600 && layout.screenHeightDp >= 520) {
                    // 小屏竖屏上导航栏和手势区同时报 0 时，配合底栏内外边距避开底部 48 dp。
                    nextBottom = 30;
                }
                if (imeHeight > 0) nextBottom = 0;
                int nextLeft = (int)Math.ceil(sys.left / density);
                int nextRight = (int)Math.ceil(sys.right / density);
                if (top != nextTop || bottom != nextBottom || left != nextLeft || right != nextRight) {
                    top = nextTop;
                    bottom = nextBottom;
                    left = nextLeft;
                    right = nextRight;
                    pushDisplay();
                }
                return WindowInsets.CONSUMED;
            });
            root.requestApplyInsets();
        }
        applyAppearance(night());
    }

    private void applyAppearance(boolean dark) {
        if (closed) return;
        Window w = getWindow();
        int background = dark ? 0xff0e1016 : 0xfff4f6fa;
        root.setBackgroundColor(background);
        web.setBackgroundColor(background);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = w.getInsetsController();
            int flags = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            if (controller != null) controller.setSystemBarsAppearance(dark ? 0 : flags, flags);
        } else {
            int flags = dark ? 0 : View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (!dark && Build.VERSION.SDK_INT >= 26) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            w.getDecorView().setSystemUiVisibility(immersive ? flags | FOCUS_FLAGS : flags);
            w.setStatusBarColor(dark ? 0xff17263a : 0xffdeedff);
            w.setNavigationBarColor(Build.VERSION.SDK_INT >= 26 ? background : 0xff182034);
        }
    }

    private static final int FOCUS_FLAGS = View.SYSTEM_UI_FLAG_FULLSCREEN
            | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION;

    private void setStudyFocus(boolean enabled) {
        if (immersive == enabled) return;
        immersive = enabled;
        Window window = getWindow();
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = window.getInsetsController();
            if (c != null) {
                if (enabled) {
                    c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                    c.hide(WindowInsets.Type.systemBars());
                } else {
                    c.show(WindowInsets.Type.systemBars());
                    c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_DEFAULT);
                }
            }
        } else {
            View decor = window.getDecorView();
            int current = decor.getSystemUiVisibility();
            decor.setSystemUiVisibility(enabled ? current | FOCUS_FLAGS : current & ~FOCUS_FLAGS);
        }
        root.requestApplyInsets();
    }

    private void pushDisplay() { pushDisplay(null); }

    private void pushDisplay(Runnable afterDisplay) {
        if (closed || !pageReady) return;
        web.evaluateJavascript("(function(){var s=document.documentElement.style;"
                + "s.setProperty('--native-top','" + top + "px');"
                + "s.setProperty('--native-bottom','" + bottom + "px');"
                + "s.setProperty('--native-left','" + left + "px');"
                + "s.setProperty('--native-right','" + right + "px');"
                + "window.tssSystemDark=" + night() + ";"
                + "window.tssReducedMotion=" + reducedMotion() + ";"
                + "if(typeof window.tssRefreshTheme==='function')window.tssRefreshTheme()})()",
                afterDisplay == null ? null : result -> { if (!closed) afterDisplay.run(); });
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        paintWelcome();
        setFontScale(config);
        root.requestApplyInsets();
        if (pageReady) pushDisplay(); else applyAppearance(night());
    }

    private void setFontScale(Configuration config) {
        web.getSettings().setTextZoom(Math.max(90, Math.min(125, Math.round(config.fontScale * 100))));
    }

    // 只开放必要的界面反馈，不向网页提供文件、凭据或命令执行接口。
    // 网页首屏和窗口安全区都已就绪，才请求 WebView 交付实际画面。
    private void revealWhenDrawn(final int id, boolean timeout) {
        if (id != loadId || closed || failed || !pageReady || drawRequested) return;
        if (!timeout && (!contentReady || !insetsReady)) return;
        drawRequested = true;
        web.postVisualStateCallback(id, new WebView.VisualStateCallback() {
            @Override public void onComplete(long requestId) {
                if (requestId == loadId && !closed && !failed && pageReady) hideWelcome();
            }
        });
    }

    void archiveDone(int result) {
        runOnUiThread(()->{
            if(!closed && pageReady)web.evaluateJavascript(
                    "window.tssArchiveDone&&window.tssArchiveDone("+result+")",null);
        });
    }

    public final class UiBridge {
        @JavascriptInterface public boolean beginArchive(String name, int size){return archives.begin(name,size);}
        @JavascriptInterface public boolean appendArchive(String data){return archives.append(data);}
        @JavascriptInterface public boolean saveArchive(){return archives.save();}
        @JavascriptInterface public void cancelArchive(){archives.cancel();}
        @JavascriptInterface public void shareText(String text){runOnUiThread(()->files.share(text));}
        @JavascriptInterface public void saveText(String text){if(text!=null)runOnUiThread(()->files.save(text));}
        @JavascriptInterface public void acceptFiles(){files.acceptShared=true;}
        @JavascriptInterface public String sharedText(){return files.text();}
        @JavascriptInterface public void clearShared(){runOnUiThread(files::clear);}
        @JavascriptInterface public boolean noticeJobEnabled(){return NoticeJob.enabled(MainActivity.this);}
        @JavascriptInterface public void setNoticeJob(boolean on){runOnUiThread(()->enableNotices(on));}
        @JavascriptInterface public void noticeSeen(String key){runOnUiThread(()->NoticeJob.seen(MainActivity.this,key));}
        @JavascriptInterface public boolean updateJobEnabled(){return ReleaseJob.enabled(MainActivity.this);}
        @JavascriptInterface public void setUpdateJob(boolean on){runOnUiThread(()->enableAlerts(on));}
        @JavascriptInterface public void releaseSeen(int code){runOnUiThread(()->ReleaseJob.seen(MainActivity.this,code));}
        @JavascriptInterface public void contentReady() {
            runOnUiThread(() -> {
                contentReady = true;
                openEntry();
                revealWhenDrawn(loadId, false);
            });
        }
        @JavascriptInterface public void appearance(final boolean dark) {
            runOnUiThread(() -> applyAppearance(dark));
        }
        @JavascriptInterface public boolean studySpeechAvailable() { return !closed && speech.available(); }
        @JavascriptInterface public boolean speakStudy(String text) {
            if (closed || text == null || text.isEmpty() || text.length() > 48000 || !speech.available()) return false;
            runOnUiThread(() -> {
                if (!closed && foreground && pageReady) speech.speak(text);
            });
            return true;
        }
        @JavascriptInterface public void stopStudySpeech() { runOnUiThread(speech::stop); }
        @JavascriptInterface public void studyWidget(boolean enabled, int minutes, int days, int seen, int pending, int passed) {
            runOnUiThread(() -> {
                if (closed || !pageReady) return;
                try { OverviewWidget.update(MainActivity.this, enabled, minutes, days, seen, pending, passed); }
                catch (RuntimeException ignored) { /* 桌面服务不可用时不打断练习。 */ }
            });
        }
        @JavascriptInterface public void studyFocus(boolean on) {
            runOnUiThread(() -> { if (!closed && pageReady) setStudyFocus(on); });
        }
        @JavascriptInterface public void tick() {
            haptic("select");
        }
        @JavascriptInterface public void haptic(final String kind) {
            runOnUiThread(() -> {
                if (closed || !pageReady || !web.isHapticFeedbackEnabled()) return;
                int effect;
                if ("select".equals(kind)) effect = HapticFeedbackConstants.CLOCK_TICK;
                else if ("page".equals(kind)) effect = Build.VERSION.SDK_INT >= 27
                        ? HapticFeedbackConstants.TEXT_HANDLE_MOVE : HapticFeedbackConstants.CLOCK_TICK;
                else if ("finish".equals(kind)) effect = Build.VERSION.SDK_INT >= 30
                        ? HapticFeedbackConstants.CONTEXT_CLICK : HapticFeedbackConstants.LONG_PRESS;
                else if ("confirm".equals(kind)) effect = Build.VERSION.SDK_INT >= 30
                        ? HapticFeedbackConstants.CONFIRM : HapticFeedbackConstants.VIRTUAL_KEY;
                else if ("reject".equals(kind)) effect = Build.VERSION.SDK_INT >= 30
                        ? HapticFeedbackConstants.REJECT : HapticFeedbackConstants.LONG_PRESS;
                else return;
                if (!web.performHapticFeedback(effect) && effect != HapticFeedbackConstants.CLOCK_TICK) {
                    web.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
                }
            });
        }
    }

    private boolean local(Uri uri) {
        return uri != null && "http".equals(uri.getScheme()) && "127.0.0.1".equals(uri.getHost())
                && uri.getPort() == PORT && uri.getUserInfo() == null;
    }

    private void configureWeb() {
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setSupportZoom(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        setFontScale(getResources().getConfiguration());
        if (Build.VERSION.SDK_INT >= 33) settings.setAlgorithmicDarkeningAllowed(false);
        else if (Build.VERSION.SDK_INT >= 29) settings.setForceDark(WebSettings.FORCE_DARK_OFF);
        WebView.setWebContentsDebuggingEnabled(false);
        web.addJavascriptInterface(new UiBridge(), "TssUI");
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri uri = req.getUrl();
                if (local(uri)) {
                    if ("/api/import/template".equals(uri.getPath())) {
                        files.save(null);
                        return true;
                    }
                    return false;
                }
                if (req.isForMainFrame() && req.hasGesture() && "https".equals(uri.getScheme())) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, uri)); }
                    catch (Exception ignored) { toast("没有可用的浏览器"); }
                }
                return true;
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                if (local(req.getUrl())) return null;
                return new WebResourceResponse("text/plain", "UTF-8", new ByteArrayInputStream(new byte[0]));
            }

            @Override public void onPageFinished(WebView view, String url) {
                if (failed || closed || !local(Uri.parse(url))) return;
                final int id = loadId;
                view.evaluateJavascript("typeof window.tssBack==='function'", loaded -> {
                    if (id != loadId || closed || failed) return;
                    if (!"true".equals(loaded)) {
                        error("界面加载失败，请更新 Android 系统 WebView 后重试。");
                        return;
                    }
                    pageReady = true;
                    openEntry();
                    pushDisplay(() -> {
                        if (id != loadId || closed || failed || !pageReady) return;
                        insetsReady = true;
                        revealWhenDrawn(id, false);
                        // 后端异常时仍然展示网页错误提示与重试按钮。
                        if (!drawRequested) root.postDelayed(() -> revealWhenDrawn(id, true), 2800);
                    });
                });
            }

            @Override public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame() && !closed) error("无法连接本机服务。请重试，题库和练习记录会保留。");
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                files.pick(callback,params);
                return true;
            }
        });
        web.setDownloadListener((url, agent, disposition, type, length) -> {
            if ((BASE + "/api/import/template").equals(url)) files.save(null);
        });
    }


    @Override protected void onActivityResult(int request, int result, Intent data) {
        if (!archives.result(request,result,data) && !files.result(request,result,data)) super.onActivityResult(request,result,data);
    }

    HttpURLConnection connection(String path, int timeout) throws java.io.IOException {
        HttpURLConnection c = (HttpURLConnection)new URL(BASE + path).openConnection();
        c.setUseCaches(false);
        c.setInstanceFollowRedirects(false);
        c.setConnectTimeout(timeout);
        c.setReadTimeout(timeout);
        return c;
    }

    private boolean alive() {
        HttpURLConnection c = null;
        try {
            c = connection("/api/health", 350);
            if (c.getResponseCode() != 200) return false;
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(c.getInputStream(), "UTF-8"))) {
                return ("tishuashua-" + version).equals(reader.readLine());
            }
        } catch (Exception ex) { return false; }
        finally { if (c != null) c.disconnect(); }
    }

    private void launch() throws java.io.IOException {
        File files = getFilesDir();
        File db = new File(files, "tishuashua.db");
        File bin = new File(getApplicationInfo().nativeLibraryDir, "libtishuashua.so");
        ProcessBuilder pb = new ProcessBuilder(bin.getAbsolutePath());
        pb.directory(files);
        pb.environment().put("TISHUA_DB", db.getAbsolutePath());
        // 按系统给出的最小宽度区分平板和手机，不读取 IMEI、序列号或通讯录。
        boolean tablet = getApplicationContext().getResources().getConfiguration().smallestScreenWidthDp >= 600;
        pb.environment().put("TISHUA_DEVICE_KIND", tablet ? "tablet" : "phone");
        pb.environment().put("TISHUA_INSTALL_DIR", getNoBackupFilesDir().getAbsolutePath());
        pb.environment().put("PORT", String.valueOf(PORT));
        pb.environment().put("TISHUA_HOST", "127.0.0.1");
        pb.environment().put("HOME", files.getAbsolutePath());
        pb.redirectErrorStream(true);
        final Process proc = pb.start();
        server = proc;
        if (closed) {
            proc.destroy();
            return;
        }
        // 及时消费输出，避免写入无上限日志或在较旧系统上依赖重定向 API。
        new Thread(() -> {
            try (InputStream log = proc.getInputStream()) {
                byte[] buffer = new byte[2048];
                while (log.read(buffer) != -1) { }
            } catch (Exception ignored) { }
            try { proc.waitFor(); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); return; }
            runOnUiThread(() -> {
                if (closed || server != proc) return;
                server = null;
                if (starting || failed || !pageReady) return;
                reconnectNeeded = true;
                resumeService();
            });
        }, "local-output").start();
    }

    // 只恢复本机进程，不刷新 WebView，也不自动重放可能已写入的答题或导入请求。
    private void resumeService() {
        if (closed || !foreground || starting || !pageReady || !reconnectNeeded) return;
        long now = SystemClock.elapsedRealtime();
        if (lastReconnect > 0 && now - lastReconnect < 15000) {
            recoveryError();
            return;
        }
        lastReconnect = now;
        connect(true);
    }

    private void recoveryError() {
        if (closed) return;
        reconnectNeeded = true;
        showWelcome();
        message.setText("本机服务连接中断。已保留当前页面，请重新连接。");
        retry.setText("重新连接");
        retry.setVisibility(View.VISIBLE);
    }

    private void start() { connect(false); }

    private void connect(boolean preservePage) {
        if (starting || closed) return;
        if (!preservePage) {
            backRequestId++;
            backPending = false;
            pageGeneration++;
        }
        stopBackPreview(true);
        starting = true;
        retry.setVisibility(View.GONE);
        if (!preservePage) {
            failed = pageReady = reconnectNeeded = false;
            loadId++;
            contentReady = insetsReady = drawRequested = false;
            if (web != null) web.stopLoading();
            showWelcome();
            message.setText("正在打开题库…");
        } else {
            message.setText("正在重新连接题库…");
            final int task = ++loadId;
            root.postDelayed(() -> {
                if (!closed && starting && task == loadId) showWelcome();
            }, 600);
        }
        new Thread(() -> {
            boolean ready = alive();
            try {
                if (!ready && !closed) {
                    Process current = server;
                    if (current != null && !preservePage) current.destroy();
                    if (current == null || !preservePage) launch();
                    final long launchedAt = SystemClock.elapsedRealtime();
                    long limit = launchedAt + 12000;
                    while (!closed && SystemClock.elapsedRealtime() < limit) {
                        if (alive()) { ready = true; break; }
                        SystemClock.sleep(SystemClock.elapsedRealtime() - launchedAt < 650 ? 38 : 120);
                    }
                }
            } catch (Exception ignored) { }
            final boolean success = ready;
            runOnUiThread(() -> {
                if (closed) return;
                starting = false;
                if (preservePage) {
                    if (!success || server == null) {
                        recoveryError();
                        return;
                    }
                    reconnectNeeded = false;
                    hideWelcome();
                    pushDisplay();
                } else if (success) {
                    web.loadUrl(BASE + "/");
                } else error("本机服务暂时无法启动。请检查可用空间并重试，保留应用数据。");
            });
        }, "local-start").start();
    }

    private void error(String msg) {
        if (closed) return;
        failed = true;
        pageReady = false;
        showWelcome();
        message.setText(msg);
        retry.setVisibility(View.VISIBLE);
    }

    void toast(String text) {
        if (!closed) Toast.makeText(this, text, Toast.LENGTH_SHORT).show();
    }

    private void installBackCallback() {
        try {
            if (Build.VERSION.SDK_INT >= 34) BackApi34.register(this);
            else if (Build.VERSION.SDK_INT >= 33) BackApi33.register(this);
        } catch (RuntimeException ignored) {
            backCallback = null;
        }
    }

    private void beginBackPreview(float progress, int edge) {
        if (closed || !pageReady || backPending || reducedMotion()) return;
        backGestureActive = true;
        updateBackPreview(progress, edge);
    }

    private void updateBackPreview(float progress, int edge) {
        if (!backGestureActive || closed || !pageReady) return;
        backProgress = Float.isNaN(progress) ? 0f : Math.max(0f, Math.min(1f, progress));
        backEdge = edge == 1 ? 1 : 0;
        if (!backProgressPosted) {
            backProgressPosted = true;
            web.postOnAnimation(sendBackProgress);
        }
    }

    private void notifyBackCancel() {
        if (!closed && pageReady) {
            web.evaluateJavascript("if(typeof window.tssBackCancel==='function')window.tssBackCancel()", null);
        }
    }

    private void stopBackPreview(boolean notify) {
        boolean active = backGestureActive;
        backGestureActive = false;
        if (backProgressPosted) {
            web.removeCallbacks(sendBackProgress);
            backProgressPosted = false;
        }
        if (notify && active) notifyBackCancel();
    }

    private void commitBack() {
        boolean hadPreview = backGestureActive;
        stopBackPreview(false);
        if (closed || backPending) return;
        if (!pageReady) {
            if (!moveTaskToBack(true)) finish();
            return;
        }
        backPending = true;
        final int request = ++backRequestId;
        final int page = pageGeneration;
        web.evaluateJavascript("(function(){try{return typeof window.tssBack==='function'&&window.tssBack()===true}"
                + "catch(e){return false}})()", handled -> {
            if (request != backRequestId) return;
            backPending = false;
            if (closed || page != pageGeneration) return;
            if (!"true".equals(handled)) {
                if (hadPreview) notifyBackCancel();
                if (!moveTaskToBack(true)) finish();
            }
        });
    }

    @TargetApi(33)
    private static final class BackApi33 {
        static void register(MainActivity activity) {
            android.window.OnBackInvokedCallback callback = activity::commitBack;
            activity.getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback);
            activity.backCallback = callback;
        }

        static void unregister(MainActivity activity) {
            if (activity.backCallback instanceof android.window.OnBackInvokedCallback) {
                activity.getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(
                        (android.window.OnBackInvokedCallback)activity.backCallback);
                activity.backCallback = null;
            }
        }
    }

    @TargetApi(34)
    private static final class BackApi34 {
        static void register(MainActivity activity) {
            android.window.OnBackAnimationCallback callback = new android.window.OnBackAnimationCallback() {
                @Override public void onBackStarted(android.window.BackEvent event) {
                    activity.beginBackPreview(event.getProgress(), event.getSwipeEdge());
                }
                @Override public void onBackProgressed(android.window.BackEvent event) {
                    activity.updateBackPreview(event.getProgress(), event.getSwipeEdge());
                }
                @Override public void onBackCancelled() { activity.stopBackPreview(true); }
                @Override public void onBackInvoked() { activity.commitBack(); }
            };
            activity.getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback);
            activity.backCallback = callback;
        }
    }

    @Override public void onBackPressed() {
        commitBack();
    }

    // 多窗口和系统面板下，WebView 的可见性不一定与 Activity 的前台状态一致。
    private void notifyForeground(boolean active) {
        if (!closed && pageReady) web.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('tssforeground',{detail:" + active + "}))", null);
    }

    @Override protected void onPause() {
        foreground = false;
        NoticeJob.foreground=false;
        stopBackPreview(true);
        speech.stop();
        notifyForeground(false);
        web.onPause();
        super.onPause();
    }

    @Override protected void onResume() {
        super.onResume();
        foreground = true;
        NoticeJob.foreground=true;
        web.onResume();
        speech.refresh();
        notifyForeground(true);
        showNoticeState("");
        showJobState("");
        resumeService();
        pushDisplay();
    }

    @Override protected void onDestroy() {
        closed = true;
        backRequestId++;
        stopBackPreview(false);
        if (Build.VERSION.SDK_INT >= 33) {
            try { BackApi33.unregister(this); } catch (RuntimeException ignored) { }
        }
        if (motionObserverRegistered) {
            getContentResolver().unregisterContentObserver(motionObserver);
            motionObserverRegistered = false;
        }
        welcome.animate().cancel();
        speech.close();
        archives.cancel();
        files.close();
        root.removeView(web);
        web.stopLoading();
        web.removeJavascriptInterface("TssUI");
        web.destroy();
        Process current = server;
        if (current != null) current.destroy();
        super.onDestroy();
    }
}
