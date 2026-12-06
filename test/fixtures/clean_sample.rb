# frozen_string_literal: true

module PrismCopFixture
  def self.active_names(users)
    users.detect(&:active?)
  end

  def self.total_active(users)
    users.count(&:active?)
  end

  def self.all_tags(items)
    items.flat_map(&:tags)
  end
end
