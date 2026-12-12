'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const contract = require('../scripts/lib/reader-contract');
const format = require('../scripts/lib/reader-record-format');
test('new structured writing retains the floor across all source lengths; replay keeps its original rule', () => {
    for (const [sourceTextChars, legacy] of [[17999,3200],[18000,3800],[44999,3800],[45000,5000]]) {
        const options = {profile:format.INTEGRATED,editorialProfile:format.STRUCTURED_EDITORIAL,sourceTextChars};
        assert.equal(contract.readerRequirements(options).minimumChineseChars,legacy);
        const current = {...options,newWriting:true};
        assert.equal(contract.readerRequirements(current).minimumChineseChars,5000);
        assert.match(contract.buildReaderContractNotice(current),/5000–18000/);
    }
});
test('post-assembly prose floor excludes tables and captions', () => {
    for (const total of [4999,5000,18000,18001]) {
        const call = () => contract.validateNewReaderLength('甲'.repeat(total), 5, 'source');
        if (total===5000 || total===18000) assert.equal(call().total,total);
        else assert.throws(call,/5000-18000/);
    }
    for (const sections of [4,10]) assert.throws(()=>contract.validateNewReaderLength('甲'.repeat(5000),sections,'x'));
    const padded = '甲'.repeat(4499)+'\n|乙|'.repeat(501);
    assert.throws(()=>contract.validateNewReaderLength(padded,5,'x'));
    assert.equal(contract.validateNewReaderLength('甲'+padded,9,'x').prose,4500);
});
