"""离线核对英语试卷。无文件参数时生成小型合成样本，不把资料发给外部服务。
python scripts/english_paper_test.py 程序路径 [原始.csv 补全材料.csv] [--ui]
"""
import csv
import hashlib
import io
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path
from study_sync_test import request
from ui_smoke_test import instance


def example(folder, with_text):
    path = folder / ('课堂练习（含原文）.csv' if with_text else '课堂练习.csv')
    cols = ['序号','模块','题型','教材页码','题号','题干'] + ['选项'+chr(i+65) for i in range(15)] + ['答案','解析']
    if with_text:
        cols.append('材料')
    rows = []
    def add(module, kind, page, num, stem, options, answer, text=''):
        line = [str(len(rows)+1),module,kind,page,str(num),stem,*options,*(['']*(15-len(options))),answer,'第 '+str(num)+' 题解析。']
        rows.append(line+([text] if with_text else []))
    def listen(title, page):
        for n in range(16,26):
            add(title,'听力短文（四选一）',page,n,'Questions 16 to 25 are based on the passage you have just heard.',
                ['The morning train.', 'A bus to the library.', 'A walk through the park.', 'Stop '+str(n)+' on route '+page+'.'], 'ABCD'[n%4])
    def read(title,start,page):
        text='On page '+page+', a traveler explains how the old ferry came back into service.\n\nThe morning boat now leaves before sunrise.'
        for n in range(start,start+5):
            add(title,'仔细阅读（四选一）',page,n,'What does the traveler on page '+page+' describe in paragraph '+str(n-start+1)+'?',
                ['The bus route.', 'A ferry service.', 'The station.', 'A hill.'],'B',text)
    listen('正卷·听力短文','15-16')
    words='garden carries bright wider leads winter visit nearby write find morning climb slowly moves quiet'.split()
    keys='JNHDLBIEFA'
    sentences=['A map helps us ______ the river.', 'The old train ______ across the valley.', 'The library is ______.',
               'The path is ______ here.', 'We ______ the hill at dawn.', 'She ______ a small backpack.',
               'Please ______ your name here.', 'The bridge ______ to a village.', 'Snow falls every ______.', 'A rose grows in the ______.']
    article='\n\n'.join(s.replace('______',f'({i+26})\u00a0________') for i,s in enumerate(sentences))
    for i,s in enumerate(sentences):
        add('正卷·选词填空','选词填空（15 选 10）','20',26+i,s,words,keys[i]+'. '+words[ord(keys[i])-65],article)
    read('正卷·仔细阅读·第一篇',46,'23')
    read('正卷·仔细阅读·第二篇',46,'27')
    add('正卷·汉译英','汉译英（段落翻译）','—','翻译','天刚亮，渡船便出发了。',[],'At dawn, the ferry set out; the sky was pale.')
    listen('附录A·听力短文','34')
    read('附录B·仔细阅读',51,'36')
    read('附录C·仔细阅读',51,'38')
    with path.open('w',encoding='utf-8-sig',newline='') as f:
        w=csv.writer(f);w.writerow(cols);w.writerows(rows)
    return path


def check(exe, path, folder, idx, ui):
    raw=path.read_bytes()
    rows=list(csv.DictReader(io.StringIO(raw.decode('utf-8-sig'))))
    assert len(rows)==51
    with instance(exe,folder,'','check'+str(idx)) as url:
        api=request(url)
        body=dict(bank_name='英语课堂练习',file_name=path.name,format='csv',content=raw.decode('utf8'))
        begin=time.perf_counter()
        data=api('import/preview',body)
        assert data['error']==0 and data['total']==data['importable']==51
        meta=api('import/commit',body)
        bank=meta['bank_id']
        print(f'本地预检和入库 {time.perf_counter()-begin:.3f} 秒，{data["importable"]} 题，提醒 {data["warn"]} 题。')
        qs=api('practice/start',dict(bank_id=bank,mode='memorize'))['questions']
        assert Counter(q['qtype'] for q in qs)==dict(listening=20,reading=20,word_bank=10,translation=1)
        assert len({q['chapter'] for q in qs})==8
        for row,q in zip(rows,qs):
            assert q['stem']==row['题干'].strip()
            assert q['explanation']==row['解析'].strip()
            assert q['chapter']==row['模块']
            assert q['original_no']==row['题号']
            assert q['book_page']==row['教材页码'].replace('—','')
            assert q['passage']==row.get('材料','').strip()
            assert {o['key']:o['text'] for o in q['options']}=={k[-1]:v.strip() for k,v in row.items() if k.startswith('选项') and v.strip()}
            if q['qtype']=='word_bank':
                assert len(q['options'])==15 and q['blanks']==1
                k,w=row['答案'].split('.',1)
                assert k==q['answer'] and w.strip()==row['选项'+k]
            else:
                assert q['answer']==row['答案']
        print('51 题逐行核对题干、模块、题号、页码、选项、答案、解析和材料通过。')
        sections=api('exam/options?bank_id='+str(bank))['sections']
        assert {k:len(v) for k,v in sections.items()}==dict(listening=1,word_bank=1,reading=2,translation=1)
        plan={k:v[0] for k,v in sections.items()}
        body={'bank_id':bank,'duration_min':30,'paper':plan}
        assert api('exam/start',{**body,'paper':{**plan,'reading':qs[-1]['chapter']}},reject=True)==400
        keys={str(q['id']):q['answer'] for q in qs}
        for i,choice in enumerate(sections['reading']):
            plan['reading']=choice
            exam=api('exam/start',body)
            eid=exam['exam_id']
            questions=exam['questions']
            assert len(questions)==26 and all('answer' not in q and 'explanation' not in q for q in questions)
            assert not any(q['chapter'].startswith('附录') for q in questions)
            assert [q['chapter'] for q in questions[20:25]]==[choice]*5
            answers={str(q['id']):keys[str(q['id'])] for q in questions}
            tid=questions[-1]['id']
            draft='My own words; a different, valid expression.'
            answers[str(tid)]=draft
            api(f'exam/{eid}/answer',dict(question_id=tid,answer=draft))
            assert api(f'exam/{eid}')['answers'][str(tid)]==draft
            assert api('exams')['ongoing'][0]['answered']==1
            assert api(f'exam/{eid}/assess',dict(question_id=tid,points=15),reject=True)==400
            if i:
                answers.pop(str(questions[10]['id']))
            report=api(f'exam/{eid}/submit',dict(answers=answers))
            assert report['score']==45-1.5*i and report['pending']==1 and not report['wrong_ids']
            assert report['unanswered_ids']==([questions[10]['id']] if i else [])
            assert report['graded_count']==25-i and report['accuracy']==100
            grade=dict(question_id=tid,points=15-i*7)
            assert api(f'exam/{eid}/assess',{**grade,'points':22},reject=True)==400
            assert api(f'exam/{eid}/assess',{**grade,'question_id':questions[0]['id']},reject=True)==400
            final=api(f'exam/{eid}/assess',grade)
            assert (final['score'],final['pending'],final['correct_count'])==(60-i*8.5,0,26-i*2)
            assert final['wrong_ids']==([tid] if i else []) and final['graded_count']==26-i
            assert api(f'exam/{eid}/assess',grade)==final
            assert api(f'exam/{eid}/assess',{**grade,'points':0},reject=True)==400
            assert api(f'exam/{eid}')['report']==final
        attempt={'answer':'Another sentence; full text.', 'question_id':tid}
        assert api('practice/answer',attempt)['needs_review']
        assert api('practice/answer',{**attempt,'self_check':True})['is_correct']
        assert not api('practice/answer',{**attempt,'self_check':False})['is_correct']
        assert api('practice/answer',{**attempt,'self_check':True,'question_id':qs[0]['id']},reject=True)==400
        db=sqlite3.connect(folder/f'check{idx}.db')
        try:
            assert db.execute('select count(*) from answer_records where bank_id=?',(bank,)).fetchone()[0]==53
            assert db.execute('pragma quick_check').fetchall()==[('ok',)]
            assert not db.execute('pragma foreign_key_check').fetchall()
        finally:
            db.close()
        print('两篇选一、附录隔离、1.5 分选词、翻译自评、幂等与报告重开通过。')
    if ui:
        with instance(exe,folder,'','visual'+str(idx)) as url:
            subprocess.run(['node',str(Path(__file__).with_name('english_paper_ui.cjs')),url,str(path),str(idx)],check=True)
    assert hashlib.sha256(path.read_bytes()).digest()==hashlib.sha256(raw).digest()


if __name__=='__main__':
    if not __debug__ or len(sys.argv)<2:
        raise SystemExit('请提供题刷刷程序路径')
    with tempfile.TemporaryDirectory(prefix='tss-paper-') as d:
        folder=Path(d)
        exe=Path(sys.argv[1]).resolve(strict=True)
        files=[Path(p).resolve(strict=True) for p in sys.argv[2:] if p!='--ui']
        if not files:files=[example(folder,False),example(folder,True)]
        for i,p in enumerate(files):
            check(exe,p,folder,i,'--ui' in sys.argv)
