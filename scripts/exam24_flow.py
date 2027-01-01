"""从保存两套组卷模板到交卷后分组短练，临时题库与真实本地服务验收。"""
from pathlib import Path
import subprocess
import sys
import tempfile
from build_version import VERSION
from wrong_retry_test import instance, grade, practice


def run(exe, root):
    with instance(exe, root / 'templates.db', VERSION) as (api,url,_):
        content='题型,题干,答案,章节,知识点\n'+''.join(
            f'判断,复习样题 {i+1} 是否成立？,对,第一章,基本概念\n' for i in range(20))
        bank=api('import/commit',dict(bank_name="期末自测",format="csv",content=content))["bank_id"]
        ids=[x["id"] for x in practice(api,bank,'order')]
        for q in ids[:10]:
            grade(api,q,'错')
        subprocess.run(['node',str(Path(__file__).with_suffix('.cjs')),url,str(bank),*sys.argv[2:]],check=True,timeout=100)
        stats=api(f'banks/{bank}')["stats"]
        assert stats["attempts"]==12 and stats["wrong_active"] in (10,11), stats
        assert len(api('exams')['exams'])==1
        print("真实本地移动界面验证了模板存取、按比例开考、交卷报告、知识点短练和未答补练。")


if __name__=='__main__':
    with tempfile.TemporaryDirectory(prefix="tss-flow24-") as root:
        run(Path(sys.argv[1]).resolve(),Path(root))
