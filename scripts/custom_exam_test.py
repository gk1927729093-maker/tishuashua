"""自由组卷离线验收。只用临时题库，程序参数为待验证的本机客户端路径。"""
from collections import Counter
from pathlib import Path
import subprocess
import sys
import tempfile

from english_paper_test import example
from study_sync_test import request
from ui_smoke_test import instance


def seed(api):
    rows = ['章节,题型,题干,选项A,选项B,选项C,选项D,答案,解析']
    for chapter in ['基础知识', '综合练习', '附加 <章节>']:
        for i in range(1, 7):
            rows.append(f'{chapter},单选题,{chapter}第 {i} 组算式中 {i} 加 2 等于多少？,{i+2},{i+1},{i+3},{i},A,逐位相加。')
        rows.append(f'{chapter},多选题,{chapter}中哪些是质数？,2,3,4,9,AB,只有两个正因数。')
        rows.append(f'{chapter},判断题,{chapter}中零是偶数。,,,,,对,零能被二整除。')
        rows.append(f'{chapter},填空题,{chapter}中中国的首都是____。,,,,,北京,参考地理知识。')
    bank = api('import/commit', dict(bank_name='期末自测', file_name='练习.csv', format='csv',
                                    content='\n'.join(rows)))['bank_id']
    questions = api('practice/start', dict(mode='memorize', bank_id=bank))['questions']
    assert len(questions) == 27, len(questions)
    for q in questions[:2]:
        api('questions/'+str(q['id']), {'bookmarked': True}, method='PATCH')
    return bank, questions


def run(exe, folder):
    with instance(exe, folder, '', 'custom') as url:
        api = request(url)
        bank, qs = seed(api)
        cat = lambda: api('exam/catalog?bank_id='+str(bank))['groups']
        assert len(cat()) == 12 and sum(g['bookmarked'] for g in cat()) == 2
        assert sum(g['unanswered'] for g in cat()) == 27
        assert all(set(g) == {'all','kind','chapter','bookmarked','wrong','unanswered'} for g in cat())
        counts = dict(single=2, multiple=1, judge=1, fill=1)
        points = dict(single=1.5, multiple=3.5, judge=1, fill=2)
        custom = dict(counts=counts, points=points, chapters=['综合练习'], order='by_type')
        trial = dict(bank_id=bank, custom=custom, duration_min=37)
        before = api('exams')
        for invalid in [
            dict(count=5), dict(duration_min=0), dict(duration_min=301),
            dict(custom={'chapters': [], 'counts': counts}),
            dict(custom={'chapters': ['无此章节'], 'counts': counts}),
            dict(custom={'chapters': ['综合练习','综合练习'], 'counts': counts}),
            dict(custom={'counts': {'fill': 4}}), dict(custom={'counts': {'fill': 0}}),
            dict(custom={'counts': {}}),dict(custom={'counts': {'未知': 1}}),
            dict(custom={'counts': {'judge': 1}, 'scope': 'bookmarked'}),
            dict(custom={**custom,'points':{'multiple':1}}),
            dict(custom={**custom,'points':{**points,'single':.6}}),
            dict(custom={**custom,'points':{**points,'judge':0}}),
            dict(custom={**custom,'points':{**points,'fill':101}}),
            dict(custom={**custom,'order':'unknown'}),
        ]:
            assert api('exam/start',{**trial,**invalid},reject=True) in (400,422)
        assert api('exams') == before
        print('范围计数、题量与半分校验、拒绝无效请求且不创建试卷通过。')
        app = api('exam/start',{**trial,'summary_only':True})
        eid = app['exam_id']
        assert app['total'] == 5 and app['duration_sec']==2220 and not app['questions']
        detail = api(f'exam/{eid}')
        items = detail['questions']
        assert [q['qtype'] for q in items]==['single','single','multiple','judge','fill']
        assert not detail['paper60'] and detail['custom']['points']==points
        assert all('answer' not in q and 'explanation' not in q and q['chapter']=='综合练习' for q in items)
        assert len(set(q['id'] for q in items))==5
        api(f'exam/{eid}/answer',dict(question_id=items[0]['id'],answer='A'))
        assert api(f'exam/{eid}')['answers'][str(items[0]['id'])]=='A'
        answers={str(q['id']):q['answer'] for q in qs}
        chosen={str(q['id']):answers[str(q['id'])] for q in items[1:]}
        chosen[str(items[2]['id'])]='A'
        report=api(f'exam/{eid}/submit',dict(answers=chosen))
        assert (report['max_score'],report['score'],report['correct_count'])==(9.5,6,4),report
        assert api(f'exam/{eid}')['report']==report
        assert api('exams')['exams'][0]['max_score']==9.5
        assert sum(g['wrong'] for g in cat())==1 and sum(g['unanswered'] for g in cat())==22
        for scope, kinds, unique in [('wrong',{'multiple':1},{items[2]['id']}),
                                      ('bookmarked',{'single':2},{q['id'] for q in qs[:2]}),
                                      ('unanswered',{'single':13},None)]:
            exam=api('exam/start',dict(bank_id=bank,custom=dict(counts=kinds,scope=scope,order='original')))
            got=[q['id'] for q in exam['questions']]
            assert len(got)==sum(kinds.values())==len(set(got)) and got==sorted(got)
            if unique is not None:
                assert set(got)==unique
            else:
                assert not set(got).intersection(q['id'] for q in items)
        percent=api('exam/start',dict(bank_id=bank,custom={'counts':{'single':3},'order':'mixed'}))
        out=api('exam/'+str(percent['exam_id'])+'/submit',{'answers':{str(q['id']):'A' for q in percent['questions'][:2]}})
        assert (out['score'],out['max_score'])==(66.7,100)
        print('章节过滤、无重复抽题、草稿、题型分值、百分制、错题、收藏与未做题通过。')
        eng=api('import/commit',dict(bank_name='英语课堂',file_name='英语.csv',format='csv',
                                      content=example(folder,True).read_text(encoding='utf-8-sig')))['bank_id']
        keys={str(q['id']):q['answer'] for q in api('practice/start',dict(bank_id=eng,mode='memorize'))['questions']}
        plan=dict(counts={'reading':5,'translation':1},points={'reading':7,'translation':25},order='mixed')
        exam=api('exam/start',dict(bank_id=eng,custom=plan))
        reading=[q for q in exam['questions'] if q['qtype']=='reading']
        assert len({q['chapter'] for q in reading})==1
        assert [q['id'] for q in reading]==sorted(q['id'] for q in reading)
        tid=next(q['id'] for q in exam['questions'] if q['qtype']=='translation')
        answers={str(q['id']):keys[str(q['id'])] for q in reading}
        answers[str(tid)]='My own draft.'
        prefix='exam/'+str(exam['exam_id'])
        report=api(prefix+'/submit',{'answers':answers})
        assert (report['max_score'],report['score'],report['pending'])==(60,35,1)
        report=api(prefix+'/assess',dict(question_id=tid,points=12))
        assert (report['score'],report['correct_count'],report['pending'])==(55,6,0)
        assert api(prefix+'/assess',dict(question_id=tid,points=12))==report
        print('选文小题连续、自定义满分 60 分、翻译折算、自评幂等通过。')
    if '--ui' in sys.argv:
        with instance(exe,folder,'','ui') as url:
            bank,_=seed(request(url))
            subprocess.run(['node',str(Path(__file__).with_name('custom_exam_ui.cjs')),url,str(bank)],check=True)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='tss-custom-exam-') as path:
        run(Path(sys.argv[1]).resolve(),Path(path))
