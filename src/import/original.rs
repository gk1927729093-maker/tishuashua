//! 对照原文只保留在预检票据中。文本与 CSV 已在页面内存中，无需再缓存一份。
use super::ParsedRow;
use std::mem::size_of;

const TOTAL: usize = 2 * 1024 * 1024;
const ROWS: usize = 20_000;
const LINE: usize = 12 * 1024;

#[derive(Default)]
pub(crate) struct Originals {
    rows: Vec<String>,
    bytes: usize,
}

impl Originals {
    pub(crate) fn memory(&self) -> usize {
        self.bytes + self.rows.capacity() * size_of::<String>()
    }
    pub(crate) fn get(&self, index: usize) -> Option<&str> {
        self.rows
            .get(index)
            .map(String::as_str)
            .filter(|s| !s.trim().is_empty())
    }
    // 各行与预检下标一一对应。达到容量上限时不再缓存后续行，不改变解析结果。
    pub(super) fn push<'a>(&mut self, parts: impl Iterator<Item = &'a str>) {
        if self.rows.len() >= ROWS
            || self.memory()
                + LINE
                + "…（节选）".len()
                + size_of::<String>() * self.rows.len().max(4)
                > TOTAL
        {
            return;
        }
        let mut line = String::new();
        for (i, part) in parts.enumerate() {
            if line.len() >= LINE {
                line.push_str("…（节选）");
                break;
            }
            if i != 0 {
                line.push('\t');
            }
            let left = LINE.saturating_sub(line.len());
            if part.len() <= left {
                line.push_str(part);
                continue;
            }
            let mut end = left;
            while !part.is_char_boundary(end) {
                end -= 1;
            }
            line.push_str(&part[..end]);
            line.push_str("…（节选）");
            break;
        }
        line.shrink_to_fit();
        self.bytes += line.capacity();
        self.rows.push(line);
    }
    pub(crate) fn document(&mut self, text: &str, rows: &[ParsedRow]) {
        let mut starts = text.match_indices('\n').map(|(i, _)| i + 1);
        let (mut line, mut offset, mut begin) = (1usize, 0usize, None);
        for row in rows.iter().take(ROWS + 1) {
            while line < row.row && offset < text.len() {
                offset = starts.next().unwrap_or(text.len());
                line += 1;
            }
            if let Some(start) = begin.replace(offset) {
                self.push(std::iter::once(text[start..offset].trim()));
            }
        }
        if let Some(start) = begin.filter(|_| rows.len() <= ROWS) {
            self.push(std::iter::once(text[start..].trim()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn blank_positions_and_multiline_unicode_stay_bounded() {
        let mut data = Originals::default();
        let rows = [2, 5].map(|row| ParsedRow {
            row,
            ..Default::default()
        });
        data.document("\n第八题\n选项\n答案\n第十二题\n答案\n", &rows);
        assert_eq!(data.get(0), Some("第八题\n选项\n答案"));
        assert_eq!(data.get(1), Some("第十二题\n答案"));
        let long = "甲乙".repeat(LINE);
        for _ in 0..300 {
            data.push(std::iter::once(long.as_str()));
        }
        assert!(data.memory() <= TOTAL);
        assert!(data.get(2).unwrap().ends_with("（节选）"));
        assert!(data.get(299).is_none());
    }
}
