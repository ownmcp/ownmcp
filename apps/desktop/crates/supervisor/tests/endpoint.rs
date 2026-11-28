use ownmcp_supervisor::pipe_belongs_to;

const USER: &str = "S-1-5-21-1004336348-1177238915-682003330-1001";
const OTHER: &str = "S-1-5-21-1004336348-1177238915-682003330-1002";
const NAME: &str = r"\\.\pipe\dev.ownmcp.desktop-S-1-5-21-1004336348-1177238915-682003330-1001";

#[test]
fn a_pipe_of_the_current_user_by_name_server_and_owner_belongs_to_it() {
    assert!(pipe_belongs_to(USER, NAME, Some(USER), Some(USER)));
}

#[test]
fn a_pipe_whose_name_carries_another_sid_does_not() {
    let name = NAME.replace(USER, OTHER);
    assert!(!pipe_belongs_to(USER, &name, Some(USER), Some(USER)));
    assert!(!pipe_belongs_to(USER, &format!("{NAME}1"), Some(USER), Some(USER)));
}

#[test]
fn a_pipe_that_another_user_serves_or_whose_server_is_unreadable_does_not() {
    assert!(!pipe_belongs_to(USER, NAME, Some(OTHER), Some(USER)));
    assert!(!pipe_belongs_to(USER, NAME, None, Some(USER)));
}

#[test]
fn a_pipe_that_another_user_owns_or_whose_owner_is_unreadable_does_not() {
    assert!(!pipe_belongs_to(USER, NAME, Some(USER), Some(OTHER)));
    assert!(!pipe_belongs_to(USER, NAME, Some(USER), None));
}
