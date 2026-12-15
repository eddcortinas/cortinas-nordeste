# Worker `nordeste-acessos` (Cloudflare)

Esta pasta começa com `_`, então o GitHub Pages não publica no site. O código não tem senha nem chave
(a chave de assinatura e as senhas dos administradores ficam no KV `ACESSOS`).

## O que esta versão muda (dez/2026)
- Numeração por mês, separada por tipo: `ORC 12/26-001` (orçamento) e `PED 12/26-001` (pedido).
  Antes o servidor trocava esses números por 1, 2, 3...
- Contador por mês e tipo (`cfg:seq:ORC 12/26-`): dois orçamentos salvos em seguida não ganham o mesmo número.
- Guarda a data do documento (`data` no resumo) e devolve na lista.
- `GET /financeiro` e `POST /financeiro` (só administrador): contas a pagar e a receber na chave `fin:contas` (igual à EDD), prontas para quando o Financeiro completo chegar ao gerador.
- `POST /orcamentos/renumerar` (só administrador): `{aplicar:false}` mostra a prévia, `{aplicar:true}` grava.
  Só os orçamentos mudam; pedidos (tipo Pedido ou status Aprovado, Em produção, Pronto, Instalado) ficam com o número.

## Como publicar
Cloudflare → Workers → nordeste-acessos → Edit code → apagar tudo → colar este arquivo → Deploy.
