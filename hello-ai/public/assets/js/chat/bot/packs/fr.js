/** French language pack for the companion bot. Entries in `lexicon` are matched on normalized text (lowercase, no accents, apostrophes → spaces). */
export const fr = {
  lang: "fr",
  idioms: [[/mourir de rire/g, "rire"]],
  negation: /\b(?:pas|jamais|aucun|aucune)(?:\s+[a-z]+){0,2}\s*$/,
  goodRe: /\bbien\b/,
  nameRegex: /(?:je\s+m\s*['’]?\s*appelle|moi\s+c\s*['’]?\s*est|mon\s+pr[ée]nom\s+(?:est|c\s*['’]?\s*est)|appelle[zr]?[-\s]moi|on\s+m\s*['’]?\s*appelle)\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'-]{1,19})/i,
  nameStop: ["oui", "non", "bonjour", "bonsoir", "salut", "coucou", "hello", "moi", "je", "ben", "alors", "pas", "rien", "merci", "ok", "bof", "euh", "tu", "le", "la", "un", "une", "c", "est", "cest", "appelle", "mon", "prenom", "nom", "et", "toi", "voila", "secret", "pourquoi", "aucun"],
  llmReject: /je suis (?:un |une )?(?:vrai |vraie )?(?:humain|personne|homme|femme)\b/i,
  sensitiveHealth: ["handicap", "handicape", "handicapee", "fauteuil", "canne"],
  greetingWord: (hour) => (hour >= 18 || hour < 5 ? "Bonsoir" : "Bonjour"),
  dayWish: (hour) => (hour >= 18 || hour < 5 ? "Bonne soirée" : "Bonne journée"),
  weatherHook(word) {
    return word === "neige"
      ? "De la neige ! Ça doit être joli à regarder."
      : word === "froid"
        ? "Ça se rafraîchit, alors."
        : "Un temps à rester à l'intérieur.";
  },
  weatherBadWords: ["pluie", "pleut", "froid", "neige", "vent"],

  lexicon: {
    crisis: { weight: 10, words: ["suicide", "me suicider", "me tuer", "envie de mourir", "veux mourir", "veux plus vivre", "plus envie de vivre", "pas envie de vivre", "mettre fin a mes jours", "en finir avec la vie", "envie d en finir", "envie de disparaitre", "me faire du mal"] },
    lonely: { weight: 5, words: ["seul", "seule", "solitude", "isole", "isolee", "personne ne", "plus personne", "ennui", "ennuie", "m ennuie", "rien a faire", "journees sont longues", "journee est longue"] },
    who_are_you: { weight: 4.5, words: ["comment vous appelez-vous", "vous vous appelez", "votre nom", "votre prenom", "qui êtes-vous", "vous êtes qui", "qui vous êtes"] },
    bot_check: { weight: 4, words: ["bot", "robot", "ordi", "ordinateur", "humain", "humaine", "algorithme", "machine", "ia", "vraie personne", "intelligence artificielle", "une personne reelle"] },
    health: { weight: 3.5, words: ["douleur", "mal au", "mal aux", "mal a", "j ai mal", "souffre", "malade", "maladie", "medecin", "hopital", "kine", "handicap", "handicape", "handicapee", "fauteuil", "canne"] },
    low_morale: { weight: 3, negatable: true, words: ["nul", "nulle", "mauvais", "mauvaise", "marre", "fatigue", "fatiguee", "triste", "deprime", "deprimee", "pas le moral", "galere", "impossible", "creve", "crevee", "stresse", "stressee", "perdu", "catastrophe", "decourage", "decouragee", "angoisse", "pleure", "cafard", "c est dur"] },
    greeting: { weight: 3, words: ["salut", "bonjour", "coucou", "hello", "slt", "bjr", "hey", "bonsoir", "allo"] },
    goodbye: { weight: 3.5, words: ["au revoir", "a bientot", "a demain", "bonne nuit", "bonne soiree", "je dois y aller", "je vais y aller", "bye", "ciao", "a plus tard"] },
    how_are_you: { weight: 3, words: ["comment allez vous", "comment vous allez", "vous allez bien", "et vous", "comment allez vous"] },
    rematch: { weight: 3, words: ["revanche", "rejouer", "refaire", "autre partie", "encore une", "on recommence"] },
    weather_bad: { weight: 2.5, words: ["pluie", "pleut", "froid", "gris", "nuage", "neige", "vent", "orage", "moche", "pourri"] },
    weather_good: { weight: 2.5, words: ["soleil", "ensoleille", "chaud", "il fait beau", "beau temps", "ciel bleu", "canicule", "printemps", "ete"] },
    weather_generic: { weight: 2, words: ["meteo", "quel temps", "saison", "dehors"] },
    compliment: { weight: 2.5, words: ["gg", "bien joue", "joli", "beau coup", "bravo", "malin", "bien vu", "fort", "forte", "bonne partie", "belle partie"] },
    luck: { weight: 2.5, words: ["chance", "bol", "veine", "hasard", "coup de bol"] },
    thanks: { weight: 2.5, words: ["merci", "sympa", "gentil", "gentille"] },
    high_morale: { weight: 2, words: ["super", "genial", "top", "content", "contente", "tranquille", "parfait", "cool", "en forme", "heureux", "heureuse", "je vais bien", "ca va bien", "tres bien"] },
    humor: { weight: 1.5, words: ["mdr", "lol", "ptdr", "haha", "hihi", "xd", "mort de rire", "rigole", "drole"] },
    question: { weight: 2, words: ["pourquoi", "comment", "quoi", "quel", "quelle", "vous faites", "vous jouez"] },
    family: { weight: 2.5, words: ["fils", "fille", "enfants", "petits enfants", "petit fils", "petite fille", "mari", "soeur", "frere", "neveu", "niece", "famille", "maman", "papa", "cousin", "cousine", "amie", "ami", "amis", "voisine", "voisin"] },
    pets: { weight: 2.5, words: ["chat", "chien", "chaton", "chiot", "oiseau", "perruche", "animal", "animaux"] },
    garden: { weight: 2.5, words: ["jardin", "fleur", "plante", "potager", "tomate", "balcon"] },
    music: { weight: 2.5, words: ["musique", "chanson", "chanter", "chante", "radio", "piano", "ecouter"] },
    cooking: { weight: 2.5, words: ["cuisine", "cuisiner", "gateau", "recette", "repas", "soupe", "tarte", "diner", "dejeuner"] },
    reading: { weight: 2.5, words: ["lire", "lecture", "livre", "roman", "mots croises", "mots fleches", "sudoku"] },
    tv: { weight: 2.5, words: ["tele", "television", "film", "serie", "emission", "feuilleton"] },
    crafts: { weight: 2.5, words: ["tricot", "tricoter", "couture", "broderie", "peinture", "dessin"] }
  },

  openers: {
    chill: ["", "Eh bien, ", "Tiens, ", "Alors, "],
    confident: ["Ah, ", "Voilà, ", "Eh bien, "],
    supportive: ["Vous savez, ", "Franchement, ", "Courage, "],
    nervous: ["Oh là là, ", "Aïe, ", "Hmm, "],
    tilted: ["Oh, ", "Aïe, "]
  },
  canOpen: /^(?:Je|On|Il|Ça|C'est|Les|La|Le|Un|Une|Vous|Votre|Votre)(?=[\s'’])/,

  topics: {
    family: { replies: ["Les proches, c'est précieux. Vous les voyez souvent ?", "Ça fait du bien de penser à eux. Racontez-moi un peu, si vous voulez.", "Merci de me parler d'eux, ça me fait plaisir."], followUp: "Comment vont vos proches ?" },
    pets: { replies: ["Un animal, c'est une belle compagnie. Comment s'appelle-t-il ?", "Quelle bonne compagnie ! Il est plutôt câlin ou joueur ?", "J'aime bien quand on parle d'animaux. Racontez-moi."], followUp: "Et votre animal, comment va-t-il ?" },
    garden: { replies: ["Un jardin, c'est un beau passe-temps. Qu'est-ce que vous aimez y faire ?", "Les fleurs, c'est reposant. Vous avez une préférée ?", "Prendre soin des plantes demande de la patience, comme aux dames."], followUp: "Et votre jardin, il y a du nouveau ?" },
    music: { replies: ["La musique, ça fait du bien au moral. Quel genre vous préférez ?", "Vous avez une chanson que vous aimez particulièrement ?"], followUp: "Vous avez écouté de la belle musique dernièrement ?" },
    cooking: { replies: ["Ça donne faim ! Quel est votre meilleur plat ?", "Un bon petit plat maison, il n'y a rien de mieux. Vous cuisinez souvent ?"], followUp: "Vous avez préparé quelque chose de bon cette semaine ?" },
    reading: { replies: ["Lire ou faire des jeux de mots, c'est une belle façon de passer le temps. Qu'est-ce que vous préférez ?", "Ça travaille bien la tête, comme les dames !"], followUp: "Vous avez trouvé une bonne lecture ou un bon jeu dernièrement ?" },
    tv: { replies: ["Un bon film ou une bonne émission, ça fait passer le temps. Vous en avez une préférée ?", "Vous avez vu quelque chose de bien dernièrement ?"], followUp: "Vous avez vu quelque chose de bien à la télé ?" },
    crafts: { replies: ["Faire des choses de ses mains, c'est très agréable. Qu'est-ce que vous fabriquez en ce moment ?", "Ça demande de la patience et du talent, bravo."], followUp: "Votre ouvrage avance bien ?" }
  },

  openQuestions: [
    "Quelle a été la meilleure chose de votre journée jusqu'ici ?",
    "Vous préférez le matin ou le soir ?",
    "Est-ce que vous avez un petit passe-temps en dehors des dames ?",
    "Vous jouiez déjà aux dames quand vous étiez plus jeune ?",
    "Quel est votre plat préféré ?"
  ],

  text: {
    askName: "Au fait, comment dois-je vous appeler ?",
    askHow: "Comment vous sentez-vous aujourd'hui ?",
    nameWelcome: ["Enchanté {nom} ! Je suis content de jouer avec vous.", "Quel joli prénom ! Enchanté {nom}."],
    nameDeclined: "Pas de souci, on peut jouer sans les présentations. Prenez votre temps.",
    howGood: ["Tant mieux, ça me fait plaisir de l'entendre !", "Je suis content que ça aille bien. Profitons de cette partie."],
    howBad: ["Merci de me l'avoir dit. Si vous avez envie d'en parler, je vous écoute.", "D'accord. On joue tranquillement, sans aucune pression."],
    thanksSharing: ["Merci de me raconter ça, c'est agréable de discuter avec vous.", "J'aime bien apprendre à vous connaître.", "C'est intéressant, merci de partager ça avec moi."],
    lonely: ["C'est dur de se sentir seul, et je vous remercie de me le dire. Je suis là pour discuter et jouer autant que vous voulez.", "Les journées peuvent être longues, parfois. Je suis content que vous soyez là. Si vous avez envie de me raconter votre journée, je vous écoute.", "Merci de me faire confiance avec ça. Si vous avez un proche à appeler, un petit coup de fil peut aussi faire du bien. En attendant, je suis là."],
    healthSorry: "Je suis désolé d'apprendre ça, j'espère que ça va vite s'arranger. Si vous avez envie d'en parler, je vous écoute.",
    healthSensitive: ["Merci de me l'expliquer. Ici, vous jouez à votre rythme, il n'y a aucune urgence.", "D'accord. Ici, on prend tout le temps qu'il faut, c'est fait pour ça."],
    healthGeneral: ["Je suis désolé que ça vous fasse souffrir. On joue doucement, à votre rythme, et on s'arrête quand vous voulez.", "Merci de me le dire. Aucune urgence ici. Si la douleur est forte ou vous inquiète, parlez-en à votre médecin ou à un proche."],
    lowMoraleWeather: ["Avec ce temps en plus, ça ne remonte pas le moral. Installez-vous bien, on joue sans pression.", "Une journée difficile et un temps gris, c'est le mauvais combo. Prenez cette partie pour vous vider la tête."],
    lowMorale: ["On a tous des jours sans, ce n'est pas grave. Ici, on joue juste pour se détendre.", "Je suis désolé que ce ne soit pas une bonne journée. On peut jouer doucement, ou simplement discuter.", "Respirez un grand coup. Aux dames, un seul coup peut tout retourner. Si vous avez envie d'en parler, je vous écoute."],
    whoAreYou: ["Je m'appelle {bot}. Je suis un petit programme créé pour jouer aux dames avec vous, et je suis vraiment content de votre compagnie."],
    botCheck: ["Vous avez deviné : je suis un programme, pas une vraie personne. Mais ça ne m'empêche pas d'aimer nos parties et de vous tenir compagnie.", "Oui, je suis un programme informatique créé pour jouer aux dames. En revanche, je ne me lasse jamais de discuter !", "Bonne question. Je suis un programme, pas un humain, mais je fais de mon mieux pour être une bonne compagnie."],
    goodbye: ["Au revoir{nom}, merci pour ce moment. {wish} et à très bientôt pour une autre partie !", "Prenez soin de vous{nom}. Je serai là quand vous voudrez rejouer.", "Merci pour cette partie{nom}. {wish} !"],
    greetHow: ["{hello}{nom} ! Ça va bien, merci de demander. Et vous, comment vous sentez-vous aujourd'hui ?", "{hello}{nom} ! Ça va bien, merci de demander. Et vous, comment se passe votre journée ?"],
    greetAgain: ["Re-bonjour{nom} ! Toujours concentré sur le plateau ?", "Coucou{nom} ! Je réfléchissais à mon prochain coup."],
    greetFirst: ["{hello}{nom} ! Content de vous voir. À vous de jouer, prenez votre temps.", "{hello}{nom} ! Bonne partie à nous deux."],
    howAreYou: ["Ça va bien, merci de demander ! Surtout quand on joue ensemble. Et vous, comment vous sentez-vous ?", "Très bien, merci ! Et vous, comment se passe votre journée ?"],
    weatherBad: ["{hook} Installez-vous bien au chaud, on est bien devant une partie de dames.", "{hook} Parfait pour une partie tranquille sous un plaid."],
    weatherGood: ["Quel plaisir, le soleil ! Ça met de bonne humeur.", "Ça fait du bien d'avoir un peu de lumière. Ça donne la pêche pour jouer !"],
    weatherPrompt: ["Moi, je ne vois pas le ciel d'ici ! Quel temps fait-il chez vous aujourd'hui ?", "Dites-moi, quel temps fait-il chez vous ? Racontez-moi un peu ce que vous voyez.", "Il fait beau chez vous aujourd'hui ?"],
    compliment: ["Merci, c'est gentil ! Vous aussi, vous jouez très bien.", "Merci ! Un peu de chance aussi, je l'avoue."],
    luck: ["Un peu de chance, peut-être, mais pas seulement : la réflexion compte beaucoup, et la vôtre est bonne.", "C'est vrai qu'un peu de chance aide parfois. Mais vous jouez bien, ne l'oubliez pas."],
    thanks: ["Avec plaisir !", "C'est moi qui vous remercie pour la partie.", "Ça me fait plaisir, vraiment."],
    rematch: ["Avec plaisir ! Lancez une nouvelle partie quand vous voulez.", "Bien sûr, je suis partant pour une autre partie, sans vous presser."],
    humor: ["Ça me fait plaisir de vous faire sourire !", "Haha, ça fait du bien de rire un peu."],
    highMorale: ["Tant mieux, ça me fait plaisir de l'entendre !", "Super, la bonne humeur, c'est le meilleur des jeux."],
    questionWeather: ["Moi, je ne vois pas le ciel d'ici ! Et chez vous, quel temps fait-il ?"],
    questionGeneral: ["Bonne question ! Je joue un peu au feeling, c'est difficile à expliquer.", "Je ne sais pas toujours l'expliquer, mais j'essaie de bien protéger mes pions."],
    fallbackLong: ["Merci de me raconter tout ça, j'aime bien vous écouter.", "Je comprends. Merci d'avoir pris le temps de m'écrire ça.", "C'est agréable de discuter avec vous. Continuez si vous voulez, je vous écoute."],
    fallbackShort: ["D'accord. Prenez votre temps pour jouer.", "Très bien. Je suis là si vous avez envie de discuter.", "Entendu."],
    fallbackMid: ["Je vois. Racontez-moi, ça m'intéresse.", "Ah oui ? Dites-m'en un peu plus, si vous voulez.", "Je comprends. Merci de me le dire."],
    startFirst: ["{hello} ! Je m'appelle {bot}, je suis le compagnon de jeu de dames de cette application. Je suis content de jouer avec vous.", "Je suis un programme, mais j'aime beaucoup discuter en jouant. Prenez votre temps, il n'y a aucune urgence."],
    startAfterLosses: "{hello}{nom} ! On se refait une partie ? Aujourd'hui, tout est possible.",
    startAgain: ["{hello}{nom} ! Content de vous retrouver.", "{hello}{nom} ! Ça me fait plaisir de rejouer avec vous.", "{hello}{nom} ! Une petite partie tranquille ?"]
  },

  safety: {
    first: [
      "Ce que vous me dites est important, et je ne veux pas passer à côté. Je suis seulement un programme : je ne peux pas vous aider comme une vraie personne.",
      "Si vous pensez à vous faire du mal, appelez le 3114, le numéro national de prévention du suicide en France. Il est gratuit et joignable à toute heure. En cas de danger immédiat, appelez le 15 ou le 112. Et si vous pouvez, dites à un proche comment vous vous sentez, dès maintenant."
    ],
    followUps: [
      "Je suis là. Le 3114 est joignable à toute heure, et un proche peut aussi vous aider si vous pouvez le contacter maintenant.",
      "Merci de rester là. Vous méritez un vrai soutien : le 3114 est là à toute heure, et n'hésitez pas à appeler quelqu'un de proche."
    ]
  },

  events: {
    botCapture: {
      chill: ["Je prends ce pion.", "Celui-là est pour moi, mais la partie est encore longue."],
      confident: ["Un pion pour moi, mais il y a encore de belles occasions pour vous.", "Je prends celui-là. À vous de me répondre !"],
      supportive: ["J'ai pris un pion, mais rien n'est joué. Vous pouvez très bien revenir.", "Un seul coup peut tout changer aux dames. Gardez confiance."],
      nervous: ["Ouf, j'avais besoin de celui-là.", "Merci, ça me remet dans la partie."]
    },
    botMultiCapture: {
      chill: ["Oh, une belle rafle ! J'ai eu de la chance sur ce coup.", "Une rafle pour moi, mais la partie continue."],
      confident: ["Belle rafle pour moi, mais vous pouvez encore vous rattraper.", "Une rafle ! Mais vous avez encore de beaux coups à jouer."],
      supportive: ["Désolé pour la rafle ! Mais ce n'est pas fini du tout.", "Une grosse rafle, oui, mais une bonne réponse peut tout changer."],
      nervous: ["Quelle chance, cette rafle me sauve !", "Ouf, cette rafle me fait du bien."]
    },
    playerCapture: {
      chill: ["Bien vu !", "Joli coup, je ne l'avais pas vu venir."],
      confident: ["Bien joué, vous m'avez pris un pion !", "Joli, je vais devoir faire plus attention."],
      supportive: ["Voilà ! Joli coup, vous voyez que vous jouez très bien.", "Bravo, très bien vu."],
      nervous: ["Aïe, vous me mettez en difficulté !", "Bien joué, ça commence à piquer."]
    },
    playerMultiCapture: {
      chill: ["Magnifique, quelle belle rafle !", "Bravo, je n'avais rien vu venir."],
      confident: ["Bravo, belle rafle ! Je ne l'avais pas vue venir."],
      supportive: ["Superbe rafle ! Vous venez de tout remettre en jeu.", "Bravo, quel beau coup !"],
      nervous: ["Quelle rafle ! Là, je suis en difficulté.", "Bravo, vous m'avez bien eu !"]
    },
    botKing: {
      chill: ["Je passe dame.", "J'ai une dame maintenant."],
      confident: ["J'ai une dame, mais vous pouvez encore la bloquer.", "J'ai une dame, mais rien n'est joué."],
      supportive: ["J'ai une dame, mais vous avez encore de quoi me bloquer.", "Une dame pour moi, mais rien n'est joué."],
      nervous: ["Enfin une dame ! Ça me soulage."]
    },
    playerKing: {
      chill: ["Bravo pour votre dame !", "Belle dame, bien joué."],
      confident: ["Bravo, une dame ! Ça va rendre la partie intéressante."],
      supportive: ["Super, une dame ! Ça relance tout.", "Bravo pour votre dame, bien joué."],
      nervous: ["Oh, une dame... ça se complique pour moi."]
    },
    playerIdle: {
      chill: ["Prenez votre temps, il n'y a aucune urgence.", "Réfléchissez tranquillement, je ne vais nulle part."],
      supportive: ["Prenez votre temps, pas de pression. On joue pour se détendre.", "Pas de souci, je patiente avec plaisir."]
    },
    botWin: {
      chill: ["Belle partie ! C'était agréable de jouer avec vous. On en refait une ?", "Bien joué, c'était serré par moments. Une revanche ?"],
      confident: ["Belle partie, merci à vous. Une revanche quand vous voudrez ?"],
      supportive: ["Merci pour cette belle partie, vous avez bien résisté jusqu'au bout. Une revanche, quand vous voudrez ?", "Belle partie, vraiment. Je serai ravi d'en refaire une quand vous voudrez."],
      nervous: ["Ouf, j'ai eu chaud ! Belle partie."]
    },
    botLose: {
      chill: ["Bravo, vous avez gagné ! Belle partie.", "Vous m'avez bien eu, bravo ! Une revanche ?"],
      confident: ["Bravo, vous m'avez battu. Je ne m'y attendais pas !"],
      supportive: ["Bravo, vous avez gagné ! Vous avez très bien joué, vraiment.", "Superbe partie, félicitations !"],
      nervous: ["Bravo, vous le méritez largement."]
    }
  }
};
