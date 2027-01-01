mod ai;
mod api;
mod db;
mod extract;
mod english;
mod import;
mod parse_progress;
mod models;
mod question;
mod seed;

use api::AppState;
use std::sync::{Arc, Mutex};

fn main() {
    // 解析工作进程在创建运行时和打开云数据库之前分流。
    #[cfg(feature = "web-admin")]
    if std::env::args().nth(1).as_deref() == Some("studio-parse-file") {
        api::run_studio_parser();
        return;
    }
    serve();
}

#[tokio::main]
async fn serve() {
    #[cfg(all(windows, feature = "desktop-preview"))]
    let preview = desktop::prepare();
    #[cfg(not(all(windows, feature = "desktop-preview")))]
    let preview: Option<String> = None;
    let db_path = preview.clone().unwrap_or_else(||
        std::env::var("TISHUA_DB").unwrap_or_else(|_| "tishuashua.db".to_string())
    );
    let conn = db::open(&db_path);
    let private = std::env::var("TISHUA_CLOUD_ONLY").as_deref() == Ok("1");
    if private {
        api::devices::init(&conn).expect("无法初始化设备管理");
        let args: Vec<String> = std::env::args().skip(1).collect();
        if !args.is_empty() {
            if let Err(e) = api::devices::admin(&conn, &args) {
                eprintln!("{e}");
                std::process::exit(1);
            }
            return;
        }
    } else {
        seed::seed_if_empty(&conn);
        let install_dir = if cfg!(target_os = "android") {
            std::env::var_os("TISHUA_INSTALL_DIR").map(std::path::PathBuf::from)
        } else {
            preview.as_deref().and_then(|p| std::path::Path::new(p).parent()).map(|p| p.to_owned())
        };
        if let Some(dir) = install_dir {
            api::cloud::bind_installation(&conn, &dir).expect("无法初始化本机安装信息");
        }
    }

    // 云题库访问令牌：部署在公网服务器时建议设置（TISHUA_CLOUD_TOKEN），App 里填同一个令牌才能上传 / 下载
    let cloud_token = std::env::var("TISHUA_CLOUD_TOKEN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if private && cloud_token.is_some() {
        panic!("专用云服务不应设置共享令牌");
    }
    let state = AppState { db: Arc::new(Mutex::new(conn)), cloud_token: cloud_token.clone() };
    let app = if private { api::devices::router(state) } else { api::router(state) };

    let port = std::env::var("PORT").unwrap_or_else(|_| if preview.is_some() { "38766" } else { "3000" }.to_string());
    // 打包版只监听回环地址。独立服务端仍允许按部署需要显式配置。
    let host = if preview.is_some() || private {
        "127.0.0.1".to_string()
    } else {
        std::env::var("TISHUA_HOST").unwrap_or_else(|_| {
            if cfg!(all(windows, feature = "desktop-preview")) { "127.0.0.1" } else { "0.0.0.0" }.to_string()
        })
    };
    let addr = format!("{host}:{port}");
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .unwrap_or_else(|e| panic!("端口 {port} 绑定失败：{e}。可以用环境变量 PORT 换一个端口。"));
    println!("题刷刷 v{} 已启动", env!("CARGO_PKG_VERSION"));
    println!("数据库文件位于 {db_path}");
    if private {
        println!("私有云题库正在监听 {addr}，提供邀请注册、设备配对、私有题库和公开广场。");
    } else if host == "0.0.0.0" {
        println!("当前服务面向网络监听，请只在可信网络内使用。");
        println!("云题库令牌校验已{}。", if cloud_token.is_some() { "启用" } else { "关闭" });
    } else {
        println!("请访问 http://{addr}/");
    }
    #[cfg(all(windows, feature = "desktop-preview"))]
    if preview.is_some() {
        desktop::open(&addr);
    }
    axum::serve(listener, app).await.expect("服务异常退出");
}

#[cfg(all(windows, feature = "desktop-preview"))]
mod desktop {
    use std::{env, fs, path::PathBuf, process::Command};

    // 只有独立预览程序在双击时自动打开浏览器。显式指定服务参数仍可按原方式运行。
    pub fn prepare() -> Option<String> {
        if env::var_os("PORT").is_some() || env::var_os("TISHUA_DB").is_some() { return None; }
        let base = env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(env::temp_dir);
        let dir = base.join("Tishuashua").join("Preview");
        fs::create_dir_all(&dir).expect("无法创建独立预览数据目录");
        Some(dir.join("preview.db").to_string_lossy().into_owned())
    }

    pub fn open(addr: &str) {
        println!("这是本机预览，数据与手机分开保存。关闭此窗口可停止服务。");
        let _ = Command::new("explorer.exe").arg(format!("http://{addr}/")).spawn();
    }
}
