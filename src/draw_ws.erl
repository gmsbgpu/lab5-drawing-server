-module(draw_ws).
-behaviour(cowboy_websocket).

-export([init/2, websocket_init/1, websocket_handle/2, websocket_info/2]).

init(Req, State) ->
    {cowboy_websocket, Req, State, #{max_frame_size => 8192, idle_timeout => infinity}}.

websocket_init([]) ->
    {ok, Pid} = draw_conn_sup:start_connection(self()),
    {[], {Pid, erlang:monitor(process, Pid)}}.

websocket_handle({text, Text}, {Pid, _} = State) ->
    case process_info(Pid, message_queue_len) of
        {message_queue_len, N} when N < 128 ->
            gen_server:cast(Pid, {text, Text}),
            {[], State};
        _ ->
            {[{close, 1013, <<"connection queue is full">>}], State}
    end;
websocket_handle({binary, _}, State) ->
    {[{close, 1003, <<"text JSON required">>}], State};
websocket_handle(_, State) ->
    {[], State}.

websocket_info({send, Frame}, State) ->
    {[Frame], State};
websocket_info({'DOWN', Ref, process, Pid, {shutdown, {Code, Reason}}}, {Pid, Ref} = State) ->
    {[{close, Code, Reason}], State};
websocket_info({'DOWN', Ref, process, Pid, _}, {Pid, Ref} = State) ->
    {[{close, 1011, <<"session ended">>}], State};
websocket_info(_, State) ->
    {[], State}.
