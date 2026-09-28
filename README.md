# PREÇO CERTO — MVP do Web App

Backend + frontend server-rendered do MVP, implementando o fluxo:
**cadastro → compra do Kit → 7 dias de trial → assinatura mensal (Cakto)**.

## Como rodar

```
cd preco-certo-app
npm run dev
```

Abre em `http://localhost:3000`. Não há build nem `npm install` — o projeto
não usa nenhum pacote externo (ver decisão técnica abaixo).

Rodar os testes do motor de cálculo:

```
npm test
```

## Decisão técnica obrigatória (restrição de ambiente, sem custo)

O ambiente de desenvolvimento usado para construir este MVP não tem acesso à
internet, então **não foi possível instalar pacotes npm** (Express, Prisma,
driver de Postgres, bcrypt, etc.) nem contratar qualquer serviço pago.

Pela regra combinada — "escolha a alternativa mais simples, barata e fácil de
manter" — o MVP foi construído usando **só a biblioteca padrão do Node.js
22+**, sem nenhuma dependência externa:

| Necessidade | Solução usada (sem custo, sem instalação) |
|---|---|
| Servidor HTTP / roteamento | `node:http` + um roteador de ~30 linhas |
| Banco de dados | `node:sqlite` (nativo do Node 22.5+, arquivo local) |
| Hash de senha | `node:crypto` (scrypt) |
| Sessão | token aleatório + cookie `HttpOnly`, hash guardado no banco |
| Frontend | HTML renderizado no servidor + 1 CSS simples (mobile-first) |

Isso cumpre exatamente o que foi pedido: **funciona agora, em ambiente de
desenvolvimento, sem contratar nada.** Quando o projeto for para produção,
a arquitetura aprovada na Etapa 3 (TypeScript, PostgreSQL gerenciado)
continua sendo o destino — a troca é isolada em `src/db.ts` e não afeta
nenhuma regra de negócio, porque o motor de cálculo (`src/calc.ts`) e as
rotas não sabem qual banco está por trás.

## O que foi implementado (Etapa 6)

- **Cadastro e login** (item 1): e-mail + senha, verificação de e-mail,
  recuperação de senha, isolamento de dados por usuário, mobile-first.
- **Controle de acesso** (item 2): `src/access.ts` implementa a regra única
  de decisão (trial / trial encerrado / ativa / em atraso / cancelada /
  expirada / estornada), rodando no backend em toda rota protegida — nunca
  no frontend. Usuário bloqueado é redirecionado para a tela de bloqueio
  correta, com os dados preservados.
- **Onboarding** (item 3): nome da loja, taxas, taxa fixa, margem desejada,
  margem mínima — uma vez, reaproveitado depois.
- **Produtos** (item 4): cadastrar, editar, excluir, listar, buscar.
- **Calculadora principal** (item 5): `src/calc.ts` — mesmas fórmulas da
  Etapa 1, aritmética 100% em `BigInt` (nunca ponto flutuante), preço
  recomendado sempre arredondado para cima, com a verificação de retorno
  (se a margem recalculada ficar abaixo do alvo, soma 1 centavo e confere
  de novo). 15 testes automatizados (`npm test`), incluindo os valores de
  referência aprovados nas Etapas 1 e 5.
- **Simuladores** (item 6): desconto (com desconto máximo) e aumento de
  custo (3 cenários: manter preço, manter lucro, manter margem).
- **Dashboard** (item 7): produtos cadastrados, produtos que precisam de
  atenção, resumo da loja, atalho para a Meta. Sem faturamento nem vendas.
- **Meta** (item 8): custos fixos + meta de lucro → unidades necessárias
  por produto (sem mix, conforme decisão já aprovada).
- **Pagamento/assinatura** (item 9): `POST /webhook/cakto` (`src/billing.ts`)
  recebe eventos da Cakto, valida o campo `secret` do corpo do webhook
  contra a Chave Secreta configurada (mecanismo oficial confirmado na
  documentação da Cakto — não é HMAC nem header HTTP), identifica o
  usuário pelo e-mail, ativa/renova/cancela/estorna o acesso, e concede o
  trial de 7 dias a partir da compra aprovada do Kit (uma única vez por
  e-mail). Idempotente (`UNIQUE(provider, provider_event_id)`). Sem
  checkout próprio.
- **Interface** (item 10): mobile-first, 4 áreas (Início, Produtos, Meta,
  Ajustes), sem framework de frontend.

## Limitações conhecidas (para resolver antes de vender de verdade)

1. **Sem serviço de e-mail contratado.** O link de verificação e o de
   redefinição de senha são só impressos no console do servidor
   (`[e-mail simulado] ...`). Sem isso, ninguém recebe o link de verdade.
   Não contratei nenhum serviço agora porque isso não foi autorizado nesta
   etapa — é a próxima decisão pendente antes de abrir para usuários reais.
2. **Webhook da Cakto: mecanismo de autenticação confirmado, mas ainda não
   testado com evento real do painel.** `src/billing.ts` valida `secret`
   no corpo do JSON (confirmado na documentação oficial da Cakto). O que
   falta é testar com um evento de teste real do painel — o payload de
   `refund`/`chargeback` em particular não tem exemplo documentado. Ver o
   checklist PENDENTE completo no fim de `src/billing.ts`.
3. **Checkout da Cakto não configurado.** O botão "Assinar" só aparece
   quando a variável `PRECOCERTO_CAKTO_CHECKOUT_URL` existir; sem ela, a
   tela avisa que falta configurar. Não construímos checkout próprio.
4. **SQLite é para desenvolvimento/teste**, como pedido. Antes de colocar
   no ar de verdade, decidimos juntos a forma mais simples e barata de
   hospedar (o que pode incluir voltar para PostgreSQL, conforme a
   arquitetura já aprovada).
5. **Sem painel administrativo.** A "regra fundamental" de controle de
   acesso definida no início do projeto (visão de usuários/assinaturas e
   bloqueio manual pelo administrador) não foi pedida na lista de itens
   desta etapa e não foi construída agora, para não ampliar o escopo do
   MVP. O banco já tem os campos necessários para isso (`admin_block`,
   `manual_grant_until`) prontos para quando essa tela for construída.
6. **Sem HTTPS/produção.** Rodando em HTTP puro, local — normal para
   ambiente de desenvolvimento; TLS é responsabilidade da hospedagem futura.

## Estrutura

```
preco-certo-app/
  src/
    calc.ts       — motor de cálculo (puro, sem banco/rede), Etapa 1
    access.ts     — regra única de decisão de acesso, Etapa 2
    db.ts         — schema (node:sqlite), Etapa 3
    auth.ts       — senha (scrypt) e sessão
    views.ts      — layout HTML mobile-first
    server.ts     — rotas (cadastro, produtos, simuladores, meta, webhook)
    billing.ts    — integração de pagamento (Cakto): normalização de
                    eventos, verificação de assinatura, idempotência
  tests/
    calc.test.ts    — 15 testes, valores de referência das Etapas 1 e 5
    billing.test.ts — 18 testes com payloads FICTÍCIOS (não são a
                       integração real, ver aviso no topo do arquivo)
  public/
    styles.css
```
