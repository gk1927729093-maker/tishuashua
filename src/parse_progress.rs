//! 解析线程仅向当前预检报告只读样本，编辑和入库始终使用完整预检。
//! 未通过 prepare 启动的解析（例如管理端命令行）不持有任务或锁。
use crate::import::ParsedRow;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

const MAX_JOBS: usize = 32;
const MAX_ACTIVE: usize = 4;
const RETAIN: Duration = Duration::from_secs(120);
const STOP: &str = "已取消识别，没有导入题目。";

#[derive(Default, Clone)]
pub struct Jobs(Arc<Mutex<HashMap<(i64, String), Job>>>);

#[derive(Clone, Default)]
pub struct Job {
    stop: Arc<AtomicBool>,
    data: Arc<Mutex<Snapshot>>,
}

#[derive(Default, Serialize)]
struct Snapshot {
    stage: String,
    done: usize,
    total: usize,
    parsed: usize,
    samples: Vec<Value>,
    #[serde(skip)]
    finished: Option<Instant>,
    #[serde(skip)]
    ticket: Option<String>,
}

thread_local! {
    static ACTIVE:RefCell<Option<Job>>=const{RefCell::new(None)};
}

impl Jobs {
    fn check(key: &str) -> Result<(), String> {
        if key.len() != 32 || !key.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err("识别任务编号无效".into());
        }
        Ok(())
    }
    fn cleanup(all: &mut HashMap<(i64, String), Job>) {
        all.retain(|_, job| {
            job.data
                .lock()
                .unwrap()
                .finished
                .is_none_or(|t| t.elapsed() < RETAIN)
        });
        if all.len() >= MAX_JOBS {
            let oldest = all
                .iter()
                .filter_map(|(k, j)| j.data.lock().unwrap().finished.map(|t| (k.clone(), t)))
                .min_by_key(|(_, t)| *t);
            if let Some((key, _)) = oldest {
                all.remove(&key);
            }
        }
    }
    pub fn start(&self, uid: i64, name: &str) -> Result<Job, String> {
        Self::check(name)?;
        let mut all = self.0.lock().unwrap();
        let key = (uid, name.to_owned());
        if let Some(job) = all.get(&key) {
            job.check()?;
            return Err("这份文件正在识别或已识别，请重新选择文件。".into());
        }
        Self::cleanup(&mut all);
        if all
            .values()
            .filter(|job| job.data.lock().unwrap().finished.is_none())
            .count()
            >= MAX_ACTIVE
        {
            return Err("正在识别其他文件，请稍后再试。".into());
        }
        let job = Job::default();
        all.insert(key, job.clone());
        Ok(job)
    }
    pub fn status(&self, uid: i64, name: &str) -> Result<Value, String> {
        Self::check(name)?;
        let job = self.0.lock().unwrap().get(&(uid, name.to_owned())).cloned();
        Ok(match job {
            Some(j) if j.stop.load(Ordering::Relaxed) => json!({"cancelled":true}),
            Some(j) => json!(*j.data.lock().unwrap()),
            None => json!({"stage":"正在读取文件"}),
        })
    }
    pub fn cancel(&self, uid: i64, name: String) -> Result<Option<String>, String> {
        Self::check(&name)?;
        let mut all = self.0.lock().unwrap();
        let key = (uid, name);
        // 取消请求可能比大文件上传先到，保留短期标记，防止随后创建预检缓存。
        if !all.contains_key(&key) {
            Self::cleanup(&mut all);
        }
        let job = all.entry(key).or_default();
        job.stop.store(true, Ordering::Release);
        let mut data = job.data.lock().unwrap();
        data.samples.clear();
        data.finished = Some(Instant::now());
        Ok(data.ticket.take())
    }
}
impl Job {
    fn check(&self) -> Result<(), String> {
        if self.stop.load(Ordering::Acquire) {
            Err(STOP.into())
        } else {
            Ok(())
        }
    }
    pub fn run<T>(&self, f: impl FnOnce() -> T) -> T {
        struct Session;
        impl Drop for Session {
            fn drop(&mut self) {
                if let Some(job) = ACTIVE.take() {
                    let mut data = job.data.lock().unwrap();
                    data.samples.clear();
                    data.finished = Some(Instant::now());
                    data.stage = "正在生成预览".into();
                }
            }
        }
        ACTIVE.set(Some(self.clone()));
        let _session = Session;
        f()
    }
}

// 入缓存和检查取消使用同一把任务锁。即使用户在序列化完成后点击取消，
// 取消端也能取回随后需要清理的缓存编号。
pub fn publish(ticket: &str, add: impl FnOnce()) -> Result<(), String> {
    ACTIVE.with_borrow(|job| {
        if let Some(job) = job {
            let mut data = job.data.lock().unwrap();
            job.check()?;
            add();
            data.ticket = Some(ticket.to_owned());
        } else {
            add();
        }
        Ok(())
    })
}
pub fn step(stage: &str, done: usize, total: usize) -> Result<(), String> {
    ACTIVE.with_borrow(|job| {
        if let Some(job) = job {
            job.check()?;
            let mut data = job.data.lock().unwrap();
            if data.stage != stage {
                data.stage = stage.to_owned();
            }
            data.done = done;
            data.total = total;
        }
        Ok(())
    })
}
pub fn row(row: &ParsedRow) -> Result<(), String> {
    ACTIVE.with_borrow(|job|{
        if let Some(job)=job{
            job.check()?;
            let mut data=job.data.lock().unwrap();
            data.parsed+=1;
            let i=data.parsed;
            // 首批逐题显示，后续只抽取滚动样本。长材料截取小题，避免复制整段原文。
            if i<=6 || i.is_multiple_of(40){
                let title=row.stem.rsplit_once(crate::english::SEP).map_or(row.stem.as_str(),|(_,q)|q);
                let short=|x:&str|x.chars().take(80).collect::<String>();
                if data.samples.len()==6{data.samples.remove(0);}
                data.samples.push(json!({"index":i,"row":row.row,"stem":short(title),"chapter":short(&row.chapter),
                    "original_no":short(&row.original_no),"location":short(&row.location),"invalid":!row.is_importable()}));
            }
        }
        Ok(())
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn progress_scope_cancel_and_publish() {
        let jobs = Jobs::default();
        let name = "a".repeat(32);
        let j = jobs.start(10, &name).unwrap();
        j.run(|| {
            step("正在读取表格", 2, 5).unwrap();
            row(&ParsedRow {
                row: 2,
                stem: "合成样本".into(),
                ..Default::default()
            })
            .unwrap();
            assert_eq!(jobs.status(10, &name).unwrap()["parsed"], 1);
            assert!(jobs.status(11, &name).unwrap().get("samples").is_none());
            jobs.cancel(10, name.clone()).unwrap();
            assert!(row(&Default::default()).is_err());
            assert!(publish("x", || panic!("取消后不得入缓存")).is_err());
        });
        let n = "b".repeat(32);
        jobs.cancel(10, n.clone()).unwrap();
        assert!(jobs.start(10, &n).is_err());
        jobs.start(11, &n)
            .unwrap()
            .run(|| publish("only", || {}).unwrap());
        assert_eq!(jobs.cancel(11, n).unwrap().as_deref(), Some("only"));
        assert!(step("下一轮", 0, 0).is_ok());
    }
}
