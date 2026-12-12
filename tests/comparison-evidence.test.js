'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const api = require('../scripts/lib/comparison-evidence');
test('compare signed changes using the stated baseline; rounding and zero denominators need review', () => {
    const wrong = '上升 2.7 个音素点与 2.6 个词点，去掉校准则上升 3.6 个音素点与 4.4 个词点，对应绝对值从 14.3 ± 0.3% 与 25.6 ± 0.2% 升至 17.2 ± 0.5% 与 28.6 ± 0.4%，以及 18.1 ± 0.6% 与 30.4 ± 0.5%。';
    assert.equal(api.changeIssues(wrong).length,4);
    assert.deepEqual(api.changeIssues(wrong.replace('14.3','14.5').replace('25.6','26.0')),[]);
    assert.equal(api.compareChange({from:'0',to:'3',reported:'3',relative:true}),'review');
    assert.equal(api.compareChange({from:'10',to:'8',reported:'20',direction:-1,relative:true}),'match');
    assert.equal(api.compareChange({from:'10.0',to:'8.0',reported:'2.1',direction:-1}),'review');
    assert.equal(api.changeIssues('从 10.0% 降至 8.0%，降低 9.1 个百分点').length,1);
    assert.equal(api.changeIssues('有人误称从 10.0% 降至 8.0%，降低 9.1 个百分点').length,0);
});
test('group and metric must both match', () => {
    const tables = [{header:['System','Switchboard WER [%] ↓','OpenDialog WER [%] ↓'],rows:[['A','32.01','32.91'],['B','26.62','26.14']]}];
    assert.equal(api.columnIssues('Switchboard WER 从 32.01% 降至 26.14%',tables).length,1);
    assert.equal(api.columnIssues('Switchboard WER 从 32.01% 降至 26.62%',tables).length,0);
});
test('deletion counts and fractions need different denominators', () => {
    const table={header:['Lang.','Model','Sub. (%)','Del. (%)','Ins. (%)'],rows:[
        ['Yo','Whisper','20857 (71.6)','3897 (13.4)','4396 (15.1)'],
        ['','XLS-R','24294 (76.4)','4525 (14.2)','2965 (9.3)'],
        ['Pg','Whisper','17285 (76.6)','1707 (7.6)','3559 (15.8)'],
        ['','XLS-R','22181 (86.4)','1918 (7.5)','1567 (6.1)']]};
    const t = '各语言 XLS-R 相较 Whisper 删除占比更高';
    assert.match(api.editShareIssues(t,table)[0],/Pg.*1918\/25666/);
    const warnings = [];
    const ambiguous = '四语中 XLS-R 插入占比明显低于 Whisper，而替换与删除占比更高。';
    assert.deepEqual(api.editShareIssues(ambiguous, table, m => warnings.push(m)), []);
    assert.match(warnings[0], /Pg.*1918\/25666/);
    assert.deepEqual(api.editShareIssues(t, {...table,rows:table.rows.slice(1)}), []);
    for (const claim of ['合并后删除占比更高','删除次数均更高','插入占比均更低']) {
        assert.deepEqual(api.editShareIssues(t.replace('删除占比更高',claim),table),[]);
    }
});
