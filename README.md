# PREÇO CERTO — MVP

Aplicação Node.js com frontend renderizado no servidor e banco PostgreSQL hospedado no Supabase.

## Executar localmente

Requisitos: Node.js 22.5+ e uma instância PostgreSQL acessível.

```bash
npm install
DATABASE_URL="postgresql://..." npm run dev
```

A variável `DATABASE_URL` deve conter a string PostgreSQL obtida no painel Supabase em **Connect → Session pooler** quando o host tiver apenas IPv4. Use a string completa fornecida pelo painel, substituindo a senha localmente. Nunca publique essa variável no GitHub nem a envie em conversas.

Para um backend persistente, use Session pooler (porta 5432) ou conexão direta se o host suportar IPv6. A conexão é feita pelo backend; nenhuma credencial do banco ou chave privilegiada é enviada ao navegador. O driver mantém um pool pequeno e SSL habilitado.

## Testes

```bash
npm test
```

Os testes usam SQLite temporário isolado somente para execução automatizada. A aplicação em execução normal exige PostgreSQL via `DATABASE_URL`.

## Configuração do servidor

Defina no ambiente do host:
- `DATABASE_URL`: conexão PostgreSQL do Supabase (segredo).
- `PRECOCERTO_CAKTO_WEBHOOK_SECRET`: chave secreta do webhook Cakto.
- `PRECOCERTO_ADMIN_EMAILS`: e-mails autorizados ao painel administrativo, separados por vírgula.
- `PRECOCERTO_CAKTO_CHECKOUT_URL`: link de checkout da assinatura, quando configurado.
- `PORT`: fornecida automaticamente pela hospedagem.

## Banco de dados

O projeto Supabase `preco-certo` já possui as 10 tabelas da aplicação e Row Level Security habilitado. O backend usa conexão PostgreSQL server-side; não há acesso direto do navegador às tabelas. RLS sem políticas mantém a Data API fechada ao público, enquanto o backend usa a credencial privada guardada no host.

## Funcionalidades existentes

- Cadastro, login, verificação de e-mail e redefinição de senha (envio real de e-mail ainda precisa de provedor).
- Sessões HTTP-only com tokens armazenados em hash.
- Controle de acesso por trial/assinatura, bloqueios e concessões administrativas.
- Onboarding, lojas, taxas, produtos, calculadora, simuladores e meta.
- Webhook Cakto com validação do segredo, idempotência e atualização de acesso.

## Pendências antes de vender

1. Configurar e testar o serviço de e-mail (verificação e redefinição ainda são simuladas no console).
2. Configurar `PRECOCERTO_CAKTO_WEBHOOK_SECRET` e cadastrar a URL de produção na Cakto.
3. Testar eventos reais de compra, renovação, cancelamento, reembolso e chargeback.
4. Configurar `DATABASE_URL` no host e testar conexão em produção.
5. Publicar em hospedagem e validar cadastro, login, isolamento entre usuários e pagamentos.
