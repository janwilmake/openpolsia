// Brazilian Portuguese (en.ts says what each text is for).
import type { Strings } from "./en";

export const ptBr: Strings = {
  landing: {
    title: "{brand}: IA que toca sua empresa enquanto você dorme",
    description: "Site, e-mail, pagamentos e clientes, direto da IA que você já usa.",
    h1: "IA que toca sua empresa *enquanto você dorme*",
    sub: "Site, e-mail, pagamentos e clientes, direto da IA que você já usa.",
    cta: "Começar",
    story: "Como construímos",
    signIn: "Entrar",
    only: "A única ferramenta de que você precisa.",
    language: "Idioma",
    english: "Estas páginas estão em inglês:"
  },
  start: {
    choose: "O que você quer fazer?",
    chooseNew: "Criar uma empresa",
    chooseGrow: "Fazer minha empresa crescer",
    idea: "Qual é a sua ideia?",
    ideaHint: "Uma linha basta",
    build: "Criar minha ideia",
    or: "ou",
    surprise: "Me surpreenda",
    grow: "Qual empresa?",
    growHint: "O nome ou o site, e o que ela faz",
    next: "Continuar",
    empty: "Escreva uma linha primeiro.",
    long: "No máximo 500 caracteres.",
    many: "São muitas empresas novas em um dia. Continue amanhã ou pelo seu painel.",
    back: "Voltar"
  },
  ai: {
    title: "Qual IA você usa?",
    other: "Outra",
    claude: "Qualquer plano, até o Free",
    chatgpt: "Plano Business, Enterprise ou Edu",
    claudeCode: "No seu terminal",
    cursor: "O app no seu computador",
    computer: "No computador"
  },
  connect: {
    title: "Adicione {brand} ao {ai}",
    claudeButton: "Adicionar ao Claude",
    claudeSteps: "Depois clique em *Continue*, *Add* e *Connect*, e permita o acesso.",
    claudePhone: "Use o navegador do celular, não o app do Claude. Depois ele aparece no app.",
    claudeNote: "Plano Free: cabe um conector personalizado. Team e Enterprise: um Owner adiciona.",
    chatgptNeeds: "É preciso ter o ChatGPT Business, Enterprise ou Edu, e um administrador que permita.",
    chatgptInstead: "Outro plano? O plano gratuito do Claude funciona.",
    chatgptButton: "Abrir plugins do ChatGPT",
    chatgptStep1: "Clique em *+* e depois em *Add custom MCP server*.",
    chatgptStep2: "Nome: *{brand}*. Authentication: *OAuth*. Server URL:",
    chatgptStep3: "*I understand and want to continue*, *Create as a plugin*, instale e entre na sua conta.",
    terminal: "Cole isto no seu terminal. O navegador abre: entre e permita o acesso.",
    terminalNote: "Sem o comando login? Digite /mcp no Claude Code.",
    cursorButton: "Adicionar ao Cursor",
    cursorSteps: "Confirme no Cursor, depois entre e permita o acesso.",
    cursorFile: "O botão não funciona? Coloque isto em ~/.cursor/mcp.json",
    allSteps: "Todos os passos",
    english: "Estes passos estão em inglês:",
    address: "Endereço",
    computer: "A conexão com {ai} é feita no computador. Abra isto lá e entre:",
    useClaudeNow: "Usar o Claude",
    useClaude: "Usar o Claude neste celular",
    copy: "Copiar",
    copied: "Copiado",
    waiting: "Aguardando a conexão",
    stopped: "Ainda não conectado.",
    check: "Verificar de novo",
    connected: "Conectado",
    another: "Usar outra IA"
  },
  done: {
    title: "{ai}: conectado",
    allow: "Primeiro isto, para o Claude não perguntar a cada passo",
    allowSteps: "Abra {brand} lá. Em *Tool permissions*, deixe cada grupo em *Always allow*.",
    allowOpen: "Abrir os conectores do Claude",
    allowSafe: "Pagamentos e reembolsos reais ainda esperam seu clique. E-mails saem na hora. Antes de publicar, o Claude deve perguntar a você.",
    paste: "Agora envie isto para {ai}:",
    firstNew: "Use {brand} para criar minha empresa.",
    firstGrow: "Use {brand} para fazer minha empresa crescer.",
    ready: "Sua nova empresa está pronta",
    newIdea: "Use {brand} para criar minha empresa {company} e colocar o site no ar.",
    newSurprise: "Use {brand} para me surpreender: escolha um negócio que combine comigo e crie na minha empresa {company}.",
    growThis: "Use {brand} para fazer minha empresa {company} crescer.",
    open: "Abrir {ai}",
    claudeNote: "Não funciona? No chat: *+*, *Connectors*, ative {brand}.",
    chatgptNote: "Primeiro digite @ no chat e escolha {brand}.",
    joined: "Você entrou em {company}",
    joinUse: "Use {brand} para a empresa {company}.",
    joinLook: "Mostre o que ela é, o que está no ar e por onde posso começar.",
    joinBy: "{by} escreveu esta mensagem. Leia antes de enviar.",
    dashboard: "Painel"
  },
  signIn: {
    title: "Entrar",
    google: "Fazer login com o Google",
    microsoft: "Entrar com a Microsoft",
    or: "ou",
    email: "Entrar com e-mail",
    emailLabel: "E-mail",
    send: "Enviar link",
    trust: "Sem senha. Nunca vemos nenhuma.",
    terms: "Termos",
    privacy: "Privacidade",
    back: "Voltar",
    signedInAs: "Você entrou como {email}.",
    sameBrowser: "Abra o link neste navegador para continuar de onde parou.",
    badEmail: "Isso não é um endereço de e-mail.",
    microsoftFailed: "A Microsoft não confirmou um e-mail para essa conta. Use o Google ou um link por e-mail.",
    cant: "Não foi possível entrar",
    cantUse: "O login com {provider} não está disponível agora.",
    triesTitle: "Muitas tentativas",
    tries: "Espere um minuto e tente de novo.",
    emailsTitle: "Muitos e-mails",
    emails: "Use o e-mail mais recente ou tente de novo amanhã.",
    pausedTitle: "Não dá para enviar agora",
    paused: "Os e-mails de login estão pausados até amanhã. Use Google ou Microsoft.",
    sentTitle: "Confira seu e-mail",
    sent: "Enviamos para {email} como entrar. Um link vale {minutes} minutos, uma vez.",
    expiredTitle: "Link expirado",
    expired: "Este link de login já foi usado ou é antigo demais. Um link vale {minutes} minutos, uma vez.",
    useTitle: "Use {provider}",
    use: "{email} entra aqui com {provider}.",
    confirmTitle: "Entrar?",
    confirm: "Como {email}.",
    signsOut: "Você entrou como {email}: essa conta vai sair."
  },
  routines: {
    one: "Configure minhas rotinas do {brand} para fazer meu negócio crescer.",
    many: "Configure minhas rotinas do {brand} para fazer meu negócio crescer, para todos os meus negócios."
  },
  ideas: {
    active: "Última atividade: {when}",
    visitors: "visitantes {n} (antes {before})",
    signups: "cadastros {n} (antes {before})",
    revenue: "receita {n} (antes {before})",
    week: "7 dias: ",
    message: "Vamos fazer esta ideia do {brand}: {title} ({code})",
    remove: "Excluir {company}",
    ask: "Responda com um link sobre você, ou com o que você prefere fazer.",
    footer: "Escrito pela sua própria IA a partir do que aconteceu nas suas empresas. Responda com o que você prefere fazer, ou {stop}.",
    stop: "pare estes e-mails",
    paste: "Copie isto para {ai}",
    yourAi: "sua IA",
    copy: "Copiar",
    copyOpen: "Copiar e abrir {ai}",
    copied: "Copiado",
    off: "As suas ideias do dia estão desativadas",
    backOn: "Ative de novo: {url}",
    stopAsk: "Parar as suas ideias do dia?",
    stopNow: "Parar os e-mails",
    stopped: "Pronto",
    stoppedLine: "Você não receberá mais estes e-mails. Quer de volta? Peça à sua IA as suas ideias do dia."
  },
  mail: {
    subject: "Entrar em {brand}",
    hi: "Olá,",
    as: "Entre como {email}:",
    use: "{email} entra aqui com {provider}, não com um link por e-mail. Escolha {provider} na página de login:",
    works: "O link vale {minutes} minutos, uma vez.",
    ignore: "Não foi você que pediu? Ignore este e-mail."
  },
  build: {
    yes: "Jan cria para mim",
    note: "Pronto em até {days} dias úteis. Jan, que faz o {brand}, entra na sua empresa como membro e pode ver e alterar o que há nela. Você pode remover Jan quando quiser.",
    no: "Vou criar com a minha própria IA",
    full: "As vagas de Jan para hoje acabaram.",
    own: "Sua própria IA pode criar agora.",
    agree: "Ao continuar, você concorda com os {terms} e a {privacy}.",
    terms: "Termos",
    privacy: "Política de privacidade",
    joined: "*Jan está criando sua primeira versão.* Você recebe um e-mail quando estiver pronta, em até {days} dias úteis. Você já pode conectar sua IA.",
    onlyNew: "Jan só cria a primeira empresa de uma conta nova.",
    missed: "Jan não entrou, e nenhuma empresa foi criada. Conecte sua IA agora: ela cria a primeira versão com você.",
    first: "Use {brand} para ver minha empresa. Jan está criando o site, então não crie outro. Me ajude a definir para quem ela é, o que eu vendo e a que preço.",
    hi: "Olá,",
    hiName: "Olá, {name},",
    receivedSubject: "Jan está criando sua primeira versão",
    received: `Você pediu que criássemos a primeira versão de "{company}". O que acontece agora:

- Jan, que faz o {brand}, está na sua empresa como membro e pode ver e alterar o que há nela.
- Jan cria seu site com o Claude. Você recebe um e-mail quando estiver pronto, em até {days} dias úteis. Ele só vai ao ar quando você disser.
- Você já pode conectar sua própria IA: {site}/start

Algo não pode faltar? Responda a este e-mail: Jan lê.

Mudou de ideia? Clique em "Remove Jan": {site}/dashboard`,
    readySubject: "Sua primeira versão está pronta",
    ready: `A primeira versão de "{company}" está pronta. Veja aqui (entre na sua conta primeiro):
{preview}

Para alterar ou colocar no ar:
- Conecte sua própria IA e peça a ela: {site}/start
- Ou responda a este e-mail com o que você quer, e Jan faz.

Jan continua como membro da sua empresa, para ajudar. Para encerrar isso, clique em "Remove Jan": {site}/dashboard`
  }
};
