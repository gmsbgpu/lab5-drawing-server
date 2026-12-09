-module(draw_web).

-export([child_spec/0]).

child_spec() ->
    Port = application:get_env(draw, port, 8080),
    %% Cowboy 2.13 needs a UTF-8 binary when the project path contains Cyrillic.
    Static = unicode:characters_to_binary(filename:join(code:priv_dir(draw), "static")),
    Routes = cowboy_router:compile([{'_', [
        {"/ws", draw_ws, []},
        {"/", cowboy_static, {file, filename:join(Static, <<"index.html">>)}},
        {"/[...]", cowboy_static, {dir, Static}}
    ]}]),
    Transport = #{socket_opts => [{ip, {127, 0, 0, 1}}, {port, Port},
                                  {send_timeout, 3000}, {send_timeout_close, true}]},
    Protocol = #{connection_type => supervisor, env => #{dispatch => Routes}},
    Spec = ranch:child_spec(draw_http, ranch_tcp, Transport, cowboy_clear, Protocol),
    {_, Start, Restart, Shutdown, Type, Modules} = Spec,
    #{id => draw_web, start => Start, restart => Restart,
      shutdown => Shutdown, type => Type, modules => Modules}.
