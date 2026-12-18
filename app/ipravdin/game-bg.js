(() => {
  'use strict';
  const G = PravdinGame;
  let queue = Promise.resolve();
  const prefs = G.preferences;
  browser.runtime.onInstalled?.addListener(() => {
    const task = queue.then(async () => {
      const stored = await browser.storage.local.get(['gamePrefs', 'gameState']);
      if (stored.gamePrefs?.cadenceVersion === 1) return;
      const options = prefs(stored.gamePrefs);
      if (!stored.gamePrefs?.interval || options.interval === 30) options.interval = 5;
      const state = { ...G.empty(), ...stored.gameState };
      state.nextAt = Math.min(state.nextAt || Infinity, Date.now() + options.interval * 60000);
      await browser.storage.local.set({ gamePrefs: options, gameState: state });
    });
    queue = task.catch((error) => console.error('iPravdin: cadence migration failed', error));
    return task;
  });
  browser.tabs?.onRemoved?.addListener((tabId) => {
    queue = queue
      .then(async () => {
        const { gameState } = await browser.storage.local.get(['gameState']);
        if (gameState) {
          if (gameState.encounter?.tab === tabId) gameState.encounter = null;
          gameState.imageCards = Object.fromEntries(
            Object.entries(gameState.imageCards || {}).filter(([, c]) => c.tab !== tabId),
          );
          await browser.storage.local.set({ gameState });
        }
      })
      .catch((error) => console.error('iPravdin: cannot release encounter', error));
  });
  browser.runtime.onMessage.addListener((message, sender) => {
    if (message?.channel !== 'pravdin-game') return undefined;
    const task = queue.then(async () => {
      // Firefox extension pages do not include sender.tab; verify their own tab before assigning ownership.
      if (
        !sender.tab &&
        Number.isInteger(message.tabId) &&
        sender.url?.startsWith(browser.runtime.getURL('ipravdin/options/practice.html'))
      ) {
        const tab = await browser.tabs.get(message.tabId);
        if (tab.url !== sender.url) return { error: 'Учебная вкладка уже закрыта.' };
        sender = { ...sender, tab: { id: tab.id } };
      }
      const stored = await browser.storage.local.get([
        'gameState',
        'gamePrefs',
        ...Object.keys(PravdinSettings.defaults),
      ]);
      const state = { ...G.empty(), ...stored.gameState };
      const options = prefs(stored.gamePrefs);
      const settings = PravdinSettings.normalize(stored);
      const now = Date.now();
      let responseText;
      const extensionPage = sender.url?.startsWith(
        browser.runtime.getURL?.('ipravdin/options/') || 'moz-extension://test/ipravdin/options/',
      );
      const manual = extensionPage && ['quiz', 'ticket', 'pet', 'tea', 'talk'].includes(message.action);
      const available =
        settings.activate &&
        options.enabled &&
        (!sender.tab || !PravdinSettings.blocked(new URL(sender.url).hostname, settings.excluded));
      const delay = () =>
        now + (options.debug ? options.debugIntervalSeconds * 1000 : options.interval * 60000);
      state.imageCards = Object.fromEntries(
        Object.entries(state.imageCards || {}).filter(([, c]) => c.expires > now),
      );
      const experience = (kind) => G.experience(state, kind, now);
      function createEncounter(kind, tab, ticket, debug = false) {
        const encounter = { id: `${now}-${Math.random()}`, tab, kind, expires: now + 15 * 60000, debug };
        if (kind === 'quiz') {
          encounter.question = G.nextQuestion(state);
          if (ticket) encounter.ticket = { left: 3, correct: 0, seen: [encounter.question.id] };
        }
        if (kind === 'watch') encounter.text = G.phrase(state, 'watch');
        if (kind === 'rare') {
          const chosen = debug && G.species.find((s) => s.id === message.species);
          encounter.species = (chosen || G.roll(Math.random(), Math.random(), options.rarities))?.id;
          if (!encounter.species) return null;
        }
        return encounter;
      }
      const publicState = () => ({ state, prefs: options });
      if (message.action === 'read') return publicState();
      if (message.action === 'prefs') {
        const updated = prefs(message.value);
        state.nextAt = 0;
        if (!updated.enabled) {
          state.imageCards = {};
          if (!state.encounter?.manual) state.encounter = null;
        }
        await browser.storage.local.set({ gamePrefs: updated, gameState: state });
        return { state, prefs: updated };
      } else if (message.action === 'debugEvent') {
        if (!extensionPage || !options.debug || !['quiz', 'ticket', 'watch', 'rare'].includes(message.event))
          return { error: 'Включите режим отладки.' };
        const tab = await browser.tabs.get(message.targetTab);
        if (!/^https?:/.test(tab.url || '')) return { error: 'Выберите обычную веб-страницу.' };
        if (
          !settings.activate ||
          !options.enabled ||
          PravdinSettings.blocked(new URL(tab.url).hostname, settings.excluded)
        ) {
          return { error: 'Включите игровые события и уберите сайт из исключений.' };
        }
        const ticket = message.event === 'ticket';
        state.encounter = createEncounter(ticket ? 'quiz' : message.event, tab.id, ticket, true);
        state.nextAt = delay();
      } else if (message.action === 'spawnImage') {
        if (!available || !sender.tab || !/^https?:/.test(sender.url || '')) return { card: null };
        const event =
          state.encounter?.expires > now &&
          state.encounter.tab === sender.tab.id &&
          state.encounter.id === message.encounterId &&
          state.encounter.kind === 'rare'
            ? state.encounter
            : null;
        const forced = options.debug && message.force === true;
        if (message.encounterId && !event) return { card: null };
        if (!forced && !event && Math.random() * 100 >= options.collectibleChance) return { card: null };
        if (Object.values(state.imageCards).filter((c) => c.tab === sender.tab.id).length >= 3)
          return { card: null, error: 'На странице уже три коллекционки. Соберите или очистите их.' };
        const s =
          (forced && G.species.find((s) => s.id === message.species)) ||
          (event?.species && G.species.find((s) => s.id === event.species)) ||
          G.roll(Math.random(), Math.random(), options.rarities);
        if (!s) return { card: null };
        const card = {
          id: `${now}-${Math.random()}`,
          tab: sender.tab.id,
          species: s.id,
          expires: now + 3600000,
        };
        state.imageCards[card.id] = card;
        if (event) state.encounter = null;
        await browser.storage.local.set({ gameState: state });
        return { card };
      } else if (message.action === 'releaseImage') {
        if (state.imageCards[message.id]?.tab === sender.tab?.id) delete state.imageCards[message.id];
      } else if (message.action === 'catchImage') {
        const card = state.imageCards[message.id];
        if (!available || !card || card.tab !== sender.tab?.id)
          return { error: 'Эта карточка уже собрана или встреча закончилась.' };
        delete state.imageCards[message.id];
        state.collection[card.species] = (state.collection[card.species] || 0) + 1;
        state.xp += 15;
        experience('collect');
        await browser.storage.local.set({ gameState: state });
        return {
          ...publicState(),
          text: `${G.species.find((s) => s.id === card.species).name} собран! +15 баллов.`,
        };
      } else if (message.action === 'quest') {
        if (!available) return { error: 'Включите режим Правдина и игровые события.' };
        if (PravdinSettings.blocked('ru.wikipedia.org', settings.excluded))
          return { error: 'Для пряток уберите Википедию из исключений.' };
        state.quest = {
          ...G.quests[Math.floor(Math.random() * G.quests.length)],
          id: `${now}-${Math.random()}`,
        };
      } else if (message.action === 'cancelQuest') {
        state.quest = null;
      } else if (message.action === 'found') {
        if (
          !available ||
          !state.quest ||
          !sender.tab ||
          !G.samePage(sender.url, state.quest.url) ||
          message.id !== state.quest.id
        )
          return { error: 'Этот квест уже завершён.' };
        state.quest = null;
        state.found++;
        state.xp += 25;
        experience('found');
        responseText = `${G.phrase(state, 'found')} +25 баллов.`;
      } else if (['pet', 'tea', 'talk'].includes(message.action)) {
        if (!available && !manual) return { error: 'Игровой режим выключен.' };
        const kind = message.action;
        const cooldown = { pet: 30000, tea: 300000, talk: 60000 }[kind];
        const key = { pet: 'lastPet', tea: 'lastTea', talk: 'lastTalk' }[kind];
        const ready = now - (state[key] ?? -Infinity) >= cooldown;
        if (ready) {
          state[key] = now;
          if (kind === 'pet') state.pets++;
          experience(kind);
        }
        responseText = G.phrase(state, ready || kind === 'talk' ? kind : kind + 'Wait');
        state.lastAction = { kind: ready || kind === 'talk' ? kind : 'wait', text: responseText, at: now };
      } else if (message.action === 'claim' || message.action === 'quiz' || message.action === 'ticket') {
        if ((!available && !manual) || (message.action === 'claim' && !sender.tab))
          return { error: 'На этой странице игровые события недоступны.' };
        if (state.encounter && state.encounter.expires <= now) state.encounter = null;
        if (state.encounter && manual && message.takeover) {
          if (
            state.encounter.kind === 'quiz' &&
            Boolean(state.encounter.ticket) === (message.action === 'ticket')
          )
            state.encounter.tab = sender.tab?.id ?? -1;
          else state.encounter = null;
        }
        if (state.encounter?.manual && !manual && state.encounter.tab === sender.tab?.id)
          state.encounter = null;
        if (state.encounter && state.encounter.tab !== (sender.tab?.id ?? -1))
          return { error: 'Правдин уже ждёт ответа в другой вкладке. Откройте новый опрос здесь.' };
        if (!state.encounter) {
          if (message.action === 'claim') {
            if (!state.nextAt) {
              state.nextAt = delay();
              await browser.storage.local.set({ gameState: state });
              return publicState();
            }
            if (now < state.nextAt) return publicState();
          }
          if (message.action === 'ticket' && state.ticketDay === new Date(now).toDateString())
            return { error: 'Сегодняшний билет уже выдан. Можно решать обычные задачи.' };
          const r = Math.random();
          const kind = message.action !== 'claim' ? 'quiz' : G.eventKind(r, options.events);
          if (!kind) {
            state.nextAt = delay();
            await browser.storage.local.set({ gameState: state });
            return publicState();
          }
          const ticket = message.action === 'ticket';
          state.encounter = createEncounter(kind, sender.tab?.id ?? -1, ticket);
          if (manual && state.encounter) state.encounter.manual = true;
          if (ticket) state.ticketDay = new Date(now).toDateString();
          state.nextAt = delay();
        }
      } else if (['answer', 'skip', 'catch', 'dismiss'].includes(message.action)) {
        const e = state.encounter;
        if (!available && !extensionPage) return { error: 'Игровые события отключены.' };
        if (!e || e.tab !== (sender.tab?.id ?? -1) || e.id !== message.id || e.expires < now)
          return { error: 'Эта встреча уже закончилась.' };
        let text = '';
        if (message.action === 'answer') {
          if (
            e.kind !== 'quiz' ||
            !Number.isInteger(message.answer) ||
            message.answer < 0 ||
            message.answer >= e.question.answers.length
          )
            return { error: 'Выберите вариант ответа.' };
          const correct = message.answer === e.question.correct;
          state.attempted++;
          state.solved += Number(correct);
          state.streak = correct ? state.streak + 1 : 0;
          state.best = Math.max(state.best, state.streak);
          state.xp += correct ? 10 : 0;
          experience(correct ? 'correct' : 'wrong');
          text = `${G.phrase(state, correct ? 'correct' : 'wrong')}\nПравильный ответ: ${e.question.answers[e.question.correct]}\n${e.question.explanation}`;
          if (e.ticket) {
            e.ticket.left--;
            e.ticket.correct += Number(correct);
            if (e.ticket.left) {
              e.question = G.nextQuestion(state, e.ticket.seen);
              e.ticket.seen.push(e.question.id);
              e.id = `${now}-${Math.random()}`;
            } else {
              text += `\nБилет: ${e.ticket.correct}/3. ${G.phrase(state, e.ticket.correct === 3 ? 'ticketGood' : 'ticketRetry')}`;
              if (e.ticket.correct === 3) state.xp += 20;
              state.encounter = null;
            }
          } else state.encounter = null;
        } else if (message.action === 'catch') {
          if (e.kind !== 'rare') return { error: 'Здесь некого ловить.' };
          state.collection[e.species] = (state.collection[e.species] || 0) + 1;
          state.xp += 15;
          experience('collect');
          text = `${G.species.find((s) => s.id === e.species).name} пойман! +15 баллов.`;
          state.encounter = null;
        } else {
          if (e.kind === 'quiz') {
            experience('skip');
            state.streak = 0;
            text = G.phrase(state, 'skip');
          }
          state.encounter = null;
        }
        await browser.storage.local.set({ gameState: state });
        return { ...publicState(), text };
      } else return { error: 'Неизвестное действие.' };
      await browser.storage.local.set({ gameState: state });
      return { ...publicState(), ...(responseText ? { text: responseText } : {}) };
    });
    queue = task.catch((error) => console.error('iPravdin: game update failed', error));
    return task;
  });
})();
