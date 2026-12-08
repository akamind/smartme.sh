// QA 1.10.0 (B16): nomes confundíveis com diacríticos. O esqueleto do UTS #39 §4 começa e termina
// em NFD: sem o NFD inicial, a letra cirílica pré-composta (ё, ї, ӧ) não chega ao protótipo e
// "Joёl" passa ao lado de "Joël"; sem o NFD final, marcas trocadas pelo protótipo ficam fora da
// ordem canônica e "Anà" + ypogegrammeni passa ao lado de "Aną̀". Acentos diferentes em letras
// latinas continuam sendo nomes distintos. A reativação de identidade desabilitada confere a
// unicidade (defeito anterior à 1.10.0, corrigido no gate).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';

function fixture(t) {
  const store = new Store(':memory:', { log: null });
  store.run(
    "INSERT INTO principals(id,name,kind,role,username,created_at) VALUES('admin','Admin','human','admin','admin',?)",
    Date.now(),
  );
  t.after(() => store.close());
  const admin = store.principal('admin');
  const create = name => store.createPrincipal(admin, { name, provider: 'external' }).participant;
  const refusal = name => {
    try {
      create(name);
      return null;
    } catch (error) {
      return { status: error.status, message: error.message };
    }
  };
  return { store, admin, create, refusal };
}
const confusable = { status: 409, message: 'Este nickname pode ser confundido com o de outra identidade habilitada.' };

test('letra cirílica pré-composta com diema colide com a latina (NFD antes dos protótipos)', t => {
  const f = fixture(t);
  for (const [latin, cyrillic] of [
    ['Joël', 'Jo\u0451l'], // ё
    ['Thaïs', 'Tha\u0457s'], // ї
    ['Jörg', 'J\u04e7rg'], // ӧ
    ['Zoë', 'Zo\u0451'],
  ]) {
    f.create(latin);
    assert.deepEqual(f.refusal(cyrillic), confusable, `${latin} × ${cyrillic}`);
  }
});

test('marcas trocadas pelo protótipo voltam à ordem canônica (NFD depois dos protótipos)', t => {
  const f = fixture(t);
  f.create('An\u00e0\u0345'); // à + ypogegrammeni (protótipo: ogonek)
  assert.deepEqual(f.refusal('An\u0105\u0300'), confusable); // ą + grave
});

test('acentos latinos diferentes continuam sendo nomes distintos', t => {
  const f = fixture(t);
  for (const name of ['João', 'Joao', 'Joáo', 'José', 'Jose', 'Noël', 'Noel'])
    assert.equal(f.refusal(name), null, name);
});

// {enabled:true}, como o painel envia, também confere o nickname (L1c do gate da 1.10.0).
test('reativar identidade desabilitada não pode criar nomes iguais ou confundíveis entre as habilitadas', t => {
  const f = fixture(t);
  const ivan = f.create('Ivan');
  f.store.updatePrincipal(f.admin, ivan.id, { enabled: false });
  f.create('lvan');
  f.create('ivan');
  assert.throws(() => f.store.updatePrincipal(f.admin, ivan.id, { enabled: true }), { status: 409 });
});
