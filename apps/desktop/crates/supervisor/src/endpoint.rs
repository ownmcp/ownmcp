pub fn pipe_belongs_to(user: &str, name: &str, server: Option<&str>, owner: Option<&str>) -> bool {
    name.ends_with(&format!("-{user}")) && server == Some(user) && owner == Some(user)
}
