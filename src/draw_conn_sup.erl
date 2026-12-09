-module(draw_conn_sup).
-behaviour(supervisor).

-export([start_link/0, start_connection/1, stop_connections/0, init/1]).

start_link() ->
    supervisor:start_link({local, ?MODULE}, ?MODULE, []).

start_connection(WebSocket) ->
    supervisor:start_child(?MODULE, #{
        id => make_ref(),
        start => {draw_connection, start_link, [WebSocket]},
        restart => temporary
    }).

stop_connections() ->
    [supervisor:terminate_child(?MODULE, Id)
     || {Id, _, _, _} <- supervisor:which_children(?MODULE)],
    ok.

init([]) ->
    {ok, {#{strategy => one_for_one}, []}}.
