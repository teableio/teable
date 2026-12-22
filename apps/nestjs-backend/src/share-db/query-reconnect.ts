import type ShareDB from 'sharedb';
import type { IQueryEmitter, QueryAgent, QueryBackend } from './query-cancellation';

interface IReconnectEmitter extends IQueryEmitter {
  /** Takes each op published on the collection. Private to ShareDB 5.2.2. */
  // eslint-disable-next-line @typescript-eslint/naming-convention
  _update(op: unknown): void;
}

const stop = (agent: QueryAgent, emitter: IQueryEmitter) => {
  emitter.destroy();
  for (const [id, subscribed] of Object.entries(agent.subscribedQueries)) {
    if (subscribed === emitter) delete agent.subscribedQueries[Number(id)];
  }
};

/** Holds back every op until the first poll has replaced the client's results with the server's. */
const holdUntilPolled = (agent: QueryAgent, emitter: IReconnectEmitter) => {
  const { _update: update, queryPoll } = emitter;
  const held: unknown[] = [];
  emitter._update = (op) => void held.push(op);
  let polled = false;
  emitter.queryPoll = function (done) {
    if (polled) return queryPoll.call(this, done);
    polled = true;
    queryPoll.call(this, (error) => {
      if (error) {
        stop(agent, emitter);
        return done?.(error);
      }
      emitter._update = update;
      done?.();
      for (const op of held) emitter._update(op);
    });
  };
};

/**
 * A client that reconnects names the results its query had, and ShareDB takes them for the
 * results of the subscription: it streams the live ops of those documents, polls the query to
 * correct the list, and leaves the subscription running when that poll is refused. So anyone who
 * knew a document's id could hear what happened to it, without any access to it.
 *
 * Here nothing is delivered before the poll, which runs with the connection's own credentials,
 * has answered, and a refusal ends the subscription.
 */
export const registerQueryReconnectCheck = (backend: ShareDB): void => {
  const queryBackend = backend as QueryBackend;
  const querySubscribe = queryBackend.querySubscribe;
  queryBackend.querySubscribe = function (agent, collection, query, options, callback) {
    querySubscribe.call(
      this,
      agent,
      collection,
      query,
      options,
      (error, emitter, results, extra) => {
        // With results the server has run the query itself
        if (emitter && !results) {
          holdUntilPolled(agent as QueryAgent, emitter as IReconnectEmitter);
        }
        callback(error, emitter, results, extra);
      }
    );
  };
};
