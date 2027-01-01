/* 部品の自動更新の PR で配るファイルを作り直すワークフロー（rebuild-generated.yml）が、
 * CI（ci.yml）とずれていないかを見る。
 *
 * ずれても、次に Dependabot の PR が立つまで（ひと月ほど）だれも気づかない。
 * たとえば CI が照らし合わせるファイルだけを増やすと、作り直しても CI は赤いままになる。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/* 説明のコメントにも同じ言葉が出てくるので、コメントを落として動くところだけを見る */
const read = (f) => readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), 'utf8')
  .replace(/(^|\s)#.*$/gm, '$1');
const ci = read('ci.yml');
const rebuild = read('rebuild-generated.yml');

const pick = (src, re, what) => {
  const m = re.exec(src);
  assert.ok(m, `${what} が見つからない`);
  return m[1].trim();
};

test('作り直すファイルと、CI が照らし合わせるファイルが同じ', () => {
  assert.equal(
    pick(rebuild, /^ +GENERATED: (.+)$/m, 'rebuild-generated.yml の GENERATED'),
    pick(ci, /git diff --exit-code -- (.+)$/m, 'ci.yml の git diff'),
  );
});

test('CI と同じ版の Node で作り直す', () => {
  const version = /node-version: (.+)$/m;
  assert.equal(pick(rebuild, version, 'rebuild-generated.yml の node-version'), pick(ci, version, 'ci.yml の node-version'));
});

test('書きこめるトークンを持つジョブでは、npm もビルドも動かさない', () => {
  assert.match(rebuild, /^permissions:\n +contents: read$/m, '何も書かないジョブは、読むだけにしておく');
  const [build, commit] = rebuild.split(/^ {2}commit:$/m);
  assert.ok(commit, 'commit のジョブが見つからない');
  assert.doesNotMatch(build, /: write\b/, 'build は npm の部品を動かすので、書きこみの権限を持たせない');
  assert.doesNotMatch(commit, /\b(npm|npx|node)\b/, 'commit は書きこめるので、npm の部品を動かさない');
});

test('足したあとに CI が走り、Dependabot が main に追いつかせるのをやめない', () => {
  assert.match(ci, /^ {2}workflow_dispatch:/m, 'ci.yml に workflow_dispatch が無いと、作り直したあとの CI を起こせない');
  assert.match(rebuild, /gh workflow run ci\.yml /);
  assert.match(rebuild, /git commit[\s\S]*\[dependabot skip\]/, 'コミットの題に [dependabot skip] が要る');
});
