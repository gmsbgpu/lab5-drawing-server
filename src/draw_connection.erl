-module(draw_connection).
-behaviour(gen_server).

-export([start_link/1]).
-export([init/1, handle_call/3, handle_cast/2, handle_info/2, terminate/2]).

-record(conn, {ws, ws_ref, registry_ref, width, height, size, rate, burst,
               tokens, time, name, token, tiles = []}).

start_link(WebSocket) ->
    gen_server:start_link(?MODULE, WebSocket, []).

init(WebSocket) ->
    process_flag(trap_exit, true),
    {Width, Height, Size} = draw_app:canvas(),
    Burst = application:get_env(draw, burst, 40),
    Rate = application:get_env(draw, pixels_per_second, 20),
    {ok, #conn{ws = WebSocket, ws_ref = erlang:monitor(process, WebSocket),
               registry_ref = erlang:monitor(process, draw_registry),
               width = Width, height = Height, size = Size, rate = Rate,
               burst = Burst, tokens = Burst * 1000, time = now_ms()}}.

handle_call(_, _From, State) ->
    {reply, {error, unsupported}, State}.

handle_cast({text, Text}, State) when byte_size(Text) > 4096 ->
    send_error(message_too_large, <<"maximum is 4096 bytes">>, State);
handle_cast({text, Text}, State) ->
    case decode(Text) of
        {ok, Message} -> request(Message, State);
        error -> send_error(bad_json, <<"invalid JSON">>, State)
    end.

handle_info({pixel, Token, Change}, #conn{token = Token} = State) ->
    send([#{type => pixels, changes => [Change]}], State);
handle_info({pixel, _, _}, State) ->
    {noreply, State};
handle_info(overloaded, State) ->
    overloaded(State);
handle_info({'DOWN', Ref, process, _, _}, #conn{ws_ref = Ref} = State) ->
    {stop, normal, State};
handle_info({'DOWN', Ref, process, _, _}, #conn{registry_ref = Ref} = State) ->
    unavailable(State);
handle_info({'DOWN', Ref, process, Pid, _}, State) ->
    case lists:member({Pid, Ref}, State#conn.tiles) of
        true -> unavailable(State);
        false -> {noreply, State}
    end.

terminate(_, State) ->
    [draw_tile:unsubscribe(Pid, self()) || {Pid, _} <- State#conn.tiles],
    ok.

decode(Text) ->
    try {ok, json:decode(Text)}
    catch error:_ -> error
    end.

request(#{<<"type">> := <<"join">>, <<"name">> := Name}, #conn{name = undefined} = State) ->
    case valid_name(Name) of
        true ->
            Id = <<"p-", (integer_to_binary(erlang:unique_integer([positive])))/binary>>,
            ok = draw_registry:add_player(Id, Name),
            Welcome = #{type => welcome, playerId => Id, width => State#conn.width,
                        height => State#conn.height, tileSize => State#conn.size,
                        palette => palette()},
            send_snapshot([Welcome], State#conn{name = Name});
        false ->
            send_error(bad_request, <<"name must have 1 to 32 characters">>, State)
    end;
request(#{<<"type">> := <<"join">>}, State) ->
    send_error(bad_request, <<"missing name or already joined">>, State);
request(#{<<"type">> := Type}, #conn{name = undefined} = State)
        when Type =:= <<"pixel">>; Type =:= <<"pixels">>; Type =:= <<"resync">> ->
    send_error(not_joined, <<"send join first">>, State);
request(#{<<"type">> := <<"resync">>}, State) ->
    send_snapshot([], State);
request(#{<<"type">> := <<"pixel">>} = Pixel, State) ->
    write_pixels([Pixel], State);
request(#{<<"type">> := <<"pixels">>, <<"changes">> := [_ | _] = Pixels}, State) ->
    write_pixels(Pixels, State);
request(#{<<"type">> := <<"viewport">>}, State) ->
    send_error(unsupported_viewport, <<"all tiles are subscribed">>, State);
request(_, State) ->
    send_error(bad_request, <<"unknown type or invalid fields">>, State).

valid_name(Name) when is_binary(Name), byte_size(Name) > 0 ->
    Chars = unicode:characters_to_list(Name),
    is_list(Chars) andalso length(Chars) =< 32 andalso
        lists:all(fun(C) -> C >= 32 andalso (C < 127 orelse C > 159) end, Chars);
valid_name(_) ->
    false.

write_pixels([], State) ->
    {noreply, State};
write_pixels([Pixel | Rest], State) ->
    case validate_pixel(Pixel, State) of
        {ok, X, Y, Color, Id} ->
            case take_token(State) of
                {ok, Next} ->
                    case set_pixel(X, Y, Color, Id, Next) of
                        ok -> write_pixels(Rest, Next);
                        unavailable -> unavailable(Next)
                    end;
                {limited, Next} ->
                    send_error(rate_limited, <<"too many pixels">>, Next)
            end;
        {Code, Reason} ->
            send_error(Code, Reason, State)
    end.

validate_pixel(#{<<"x">> := X, <<"y">> := Y, <<"color">> := Color} = Pixel, State)
        when is_integer(X), is_integer(Y) ->
    if
        X < 0; X >= State#conn.width; Y < 0; Y >= State#conn.height ->
            {out_of_bounds, <<"coordinates outside canvas">>};
        not is_integer(Color); Color < 0; Color > 15 ->
            {bad_color, <<"color must be an integer from 0 to 15">>};
        true ->
            {ok, X, Y, Color, maps:get(<<"id">>, Pixel, undefined)}
    end;
validate_pixel(_, _) ->
    {bad_request, <<"expected integer x and y, and a color">>}.

set_pixel(X, Y, Color, Id, #conn{size = Size, name = Name}) ->
    try
        Tile = draw_registry:tile({X div Size, Y div Size}),
        draw_tile:set_pixel(Tile, X rem Size, Y rem Size, Color, Name, Id)
    catch
        exit:_ -> unavailable;
        error:badarg -> unavailable
    end.

take_token(State) ->
    Now = now_ms(),
    Tokens = min(State#conn.burst * 1000,
                 State#conn.tokens + (Now - State#conn.time) * State#conn.rate),
    Next = State#conn{tokens = Tokens, time = Now},
    case Tokens >= 1000 of
        true -> {ok, Next#conn{tokens = Tokens - 1000}};
        false -> {limited, Next}
    end.

now_ms() ->
    erlang:monotonic_time(millisecond).

send_snapshot(Prefix, #conn{width = Width, height = Height, size = Size} = State) ->
    Token = make_ref(),
    case draw_store:read_tiles({self(), Token}) of
        {ok, Tiles} ->
            [erlang:demonitor(Ref, [flush]) || {_, Ref} <- State#conn.tiles],
            Monitors = [{Pid, erlang:monitor(process, Pid)} || {_, Pid, _} <- Tiles],
            Pixels = maps:from_list([{Coord, Local} || {Coord, _, Local} <- Tiles]),
            Image = << <<(maps:get({X rem Size, Y rem Size},
                           maps:get({X div Size, Y div Size}, Pixels), 0))>>
                       || Y <- lists:seq(0, Height - 1), X <- lists:seq(0, Width - 1) >>,
            Snapshot = #{type => snapshot, width => Width, height => Height,
                         encoding => base64, pixels => base64:encode(Image)},
            send(Prefix ++ [Snapshot], State#conn{token = Token, tiles = Monitors});
        {error, _} ->
            unavailable(State)
    end.

send_error(Code, Reason, State) ->
    send([#{type => error, code => Code, message => Reason}], State).

send(Messages, #conn{ws = WebSocket} = State) ->
    case process_info(WebSocket, message_queue_len) of
        {message_queue_len, N} when N < 128 ->
            [WebSocket ! {send, {text, json:encode(Message)}} || Message <- Messages],
            {noreply, State};
        _ ->
            overloaded(State)
    end.

overloaded(State) ->
    {stop, {shutdown, {1013, <<"slow connection">>}}, State}.

unavailable(State) ->
    {stop, {shutdown, {1012, <<"tile or registry restarted">>}}, State}.

palette() ->
    [<<"#ffffff">>, <<"#000000">>, <<"#ff4d4d">>, <<"#ff9f1a">>,
     <<"#ffd93d">>, <<"#6bcb77">>, <<"#1e90ff">>, <<"#845ef7">>,
     <<"#f06595">>, <<"#20c997">>, <<"#e8590c">>, <<"#4dabf7">>,
     <<"#9775fa">>, <<"#f783ac">>, <<"#adb5bd">>, <<"#495057">>].
