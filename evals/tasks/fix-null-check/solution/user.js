function getDisplayName(user) {
  if (user == null) return "Anonymous";
  return user.name;
}
module.exports = { getDisplayName };
