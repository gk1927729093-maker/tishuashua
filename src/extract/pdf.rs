//! 沿用 pdf-extract 的文字布局，只在真实页边界记录页码并检查取消。
//! 一次遍历文档，避免每读一页都重新查找整份 PDF 的页表。
use super::{Document, Location};
use pdf_extract::{ConvertToFmt, MediaBox, OutputDev, OutputError, PlainTextOutput, Transform};
use std::cell::RefCell;
use std::fmt;
use std::io;

struct Text<'a>(&'a RefCell<String>);
impl ConvertToFmt for Text<'_> {
    type Writer = Self;
    fn convert(self) -> Self {
        self
    }
}
impl fmt::Write for Text<'_> {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        self.0.borrow_mut().push_str(s);
        Ok(())
    }
}
struct Pages<'a> {
    buf: &'a RefCell<String>,
    writer: PlainTextOutput<Text<'a>>,
    doc: Document,
    page: usize,
}
impl OutputDev for Pages<'_> {
    fn begin_page(
        &mut self,
        num: u32,
        media: &MediaBox,
        art: Option<(f64, f64, f64, f64)>,
    ) -> Result<(), OutputError> {
        self.page = num as usize;
        self.writer = PlainTextOutput::new(Text(self.buf));
        self.writer.begin_page(num, media, art)
    }
    fn end_page(&mut self) -> Result<(), OutputError> {
        self.writer.end_page()?;
        let mut buf = self.buf.borrow_mut();
        // 分页以 PDF 自身的物理页为准。没有文字层的空页也占页码。
        for line in buf.trim_matches(['\r', '\n']).lines() {
            if line.contains(['\0', '\u{c}']) {
                self.doc.line(
                    &line.replace('\0', "").replace('\u{c}', "\n"),
                    Location::Pdf(self.page),
                );
            } else {
                self.doc.line(line, Location::Pdf(self.page));
            }
        }
        buf.clear();
        crate::parse_progress::step("正在提取 PDF 文字", self.page, self.doc.pages)
            .map_err(|e| io::Error::new(io::ErrorKind::Interrupted, e))?;
        Ok(())
    }
    fn output_character(
        &mut self,
        t: &Transform,
        w: f64,
        s: f64,
        f: f64,
        c: &str,
    ) -> Result<(), OutputError> {
        self.writer.output_character(t, w, s, f, c)
    }
    fn begin_word(&mut self) -> Result<(), OutputError> {
        self.writer.begin_word()
    }
    fn end_word(&mut self) -> Result<(), OutputError> {
        self.writer.end_word()
    }
    fn end_line(&mut self) -> Result<(), OutputError> {
        self.writer.end_line()
    }
}

pub(super) fn read(bytes: &[u8]) -> Result<Document, String> {
    crate::parse_progress::step("正在读取 PDF 文档", 0, 0)?;
    let res = std::panic::catch_unwind(|| -> Result<Document, OutputError> {
        let mut src = pdf_extract::Document::load_mem(bytes)?;
        if src.is_encrypted() {
            src.decrypt("")?;
        }
        let pages = src.get_pages().len();
        let buf = RefCell::new(String::new());
        let mut output = Pages {
            buf: &buf,
            writer: PlainTextOutput::new(Text(&buf)),
            doc: Document {
                pages,
                ..Document::default()
            },
            page: 0,
        };
        pdf_extract::output_doc(&src, &mut output)?;
        Ok(output.doc)
    });
    match res {
        Ok(Ok(doc)) => Ok(doc),
        Ok(Err(OutputError::IoError(e))) if e.kind() == io::ErrorKind::Interrupted => {
            Err(e.to_string())
        }
        Ok(Err(e)) => Err(format!("PDF 文字提取失败：{e}")),
        Err(_) => Err("PDF 解析出错（文件可能已加密或格式特殊）".into()),
    }
}
